use anyhow::{bail, Result};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DefKind {
    Enum,
    Struct,
    Message,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldType {
    Bool,
    Byte,
    Int,
    Uint,
    Float,
    String,
    Int64,
    Uint64,
    Enum(usize),
    Struct(usize),
    Message(usize),
}

#[derive(Clone, Debug)]
pub struct CompiledField {
    pub name: String,
    pub is_array: bool,
    pub ftype: FieldType,
    pub is_blob_ref: bool,
    pub is_key_str: bool,
}

#[derive(Clone, Debug)]
pub struct CompiledDef {
    pub name: String,
    pub fields: Vec<CompiledField>,
    pub by_id: HashMap<u32, usize>,
    pub enum_names: Vec<String>,
    pub enum_by_value: HashMap<u32, usize>,
}

#[derive(Clone, Debug)]
pub struct CompiledSchema {
    pub defs: Vec<CompiledDef>,
    pub guid_def_idx: Option<usize>,
    pub message_def_idx: usize,
    pub node_change_def_idx: usize,
}

pub struct ByteReader<'a> {
    pub data: &'a [u8],
    pub offset: usize,
}

impl<'a> ByteReader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, offset: 0 }
    }

    #[inline]
    pub fn read_byte(&mut self) -> Result<u8> {
        if self.offset >= self.data.len() {
            bail!("Unexpected EOF reading byte at {}", self.offset);
        }
        let b = self.data[self.offset];
        self.offset += 1;
        Ok(b)
    }

    #[inline]
    pub fn read_var_uint(&mut self) -> Result<u32> {
        let data = self.data;
        let len = data.len();
        let mut i = self.offset;
        if i >= len {
            bail!("Unexpected EOF reading varuint at {}", i);
        }
        let mut b = data[i];
        i += 1;
        let mut value = (b & 0x7f) as u32;
        if b < 0x80 {
            self.offset = i;
            return Ok(value);
        }

        if i >= len {
            bail!("Truncated varuint at {}", i);
        }
        b = data[i];
        i += 1;
        value |= ((b & 0x7f) as u32) << 7;
        if b < 0x80 {
            self.offset = i;
            return Ok(value);
        }

        if i >= len {
            bail!("Truncated varuint at {}", i);
        }
        b = data[i];
        i += 1;
        value |= ((b & 0x7f) as u32) << 14;
        if b < 0x80 {
            self.offset = i;
            return Ok(value);
        }

        if i >= len {
            bail!("Truncated varuint at {}", i);
        }
        b = data[i];
        i += 1;
        value |= ((b & 0x7f) as u32) << 21;
        if b < 0x80 {
            self.offset = i;
            return Ok(value);
        }

        if i >= len {
            bail!("Truncated varuint at {}", i);
        }
        b = data[i];
        i += 1;
        value |= ((b & 0x7f) as u32) << 28;
        self.offset = i;
        Ok(value)
    }

    #[inline]
    pub fn read_var_int(&mut self) -> Result<i32> {
        let v = self.read_var_uint()?;
        let signed = if (v & 1) != 0 { !(v >> 1) } else { v >> 1 };
        Ok(signed as i32)
    }

    #[inline]
    pub fn read_var_float(&mut self) -> Result<f32> {
        if self.offset >= self.data.len() {
            bail!("Unexpected EOF reading varfloat");
        }
        let first = self.data[self.offset];
        if first == 0 {
            self.offset += 1;
            return Ok(0.0);
        }
        if self.offset + 4 > self.data.len() {
            bail!("Truncated varfloat at {}", self.offset);
        }
        let bits = u32::from_le_bytes([
            first,
            self.data[self.offset + 1],
            self.data[self.offset + 2],
            self.data[self.offset + 3],
        ]);
        self.offset += 4;
        let rotated = bits.rotate_left(23);
        Ok(f32::from_bits(rotated))
    }

    #[inline]
    pub fn skip_var_float(&mut self) -> Result<()> {
        if self.offset >= self.data.len() {
            bail!("Unexpected EOF skipping varfloat");
        }
        if self.data[self.offset] == 0 {
            self.offset += 1;
        } else {
            if self.offset + 4 > self.data.len() {
                bail!("Truncated varfloat");
            }
            self.offset += 4;
        }
        Ok(())
    }

    #[inline]
    pub fn skip_var_uint64(&mut self) -> Result<()> {
        for _ in 0..8 {
            let b = self.read_byte()?;
            if (b & 0x80) == 0 {
                return Ok(());
            }
        }
        let _ = self.read_byte()?;
        Ok(())
    }

    #[inline]
    pub fn read_string_slice(&mut self) -> Result<&'a str> {
        let start = self.offset;
        if let Some(rel) = self.data[start..].iter().position(|&b| b == 0) {
            let end = start + rel;
            self.offset = end + 1;
            Ok(std::str::from_utf8(&self.data[start..end]).unwrap_or(""))
        } else {
            bail!("Unterminated Kiwi string at {}", start);
        }
    }

    #[inline]
    pub fn read_string_lossy(&mut self) -> Result<String> {
        let start = self.offset;
        if let Some(rel) = self.data[start..].iter().position(|&b| b == 0) {
            let end = start + rel;
            self.offset = end + 1;
            Ok(String::from_utf8_lossy(&self.data[start..end]).into_owned())
        } else {
            bail!("Unterminated Kiwi string at {}", start);
        }
    }

    #[inline]
    pub fn skip_string(&mut self) -> Result<()> {
        let start = self.offset;
        if let Some(rel) = self.data[start..].iter().position(|&b| b == 0) {
            self.offset = start + rel + 1;
            Ok(())
        } else {
            bail!("Unterminated Kiwi string at {}", start);
        }
    }

    #[inline]
    pub fn skip_byte_array(&mut self) -> Result<()> {
        let len = self.read_var_uint()? as usize;
        if self.offset + len > self.data.len() {
            bail!("Byte array exceeds buffer length");
        }
        self.offset += len;
        Ok(())
    }
}

#[inline]
pub fn write_var_uint(out: &mut Vec<u8>, mut value: u32) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            break;
        } else {
            out.push(byte | 0x80);
        }
    }
}

pub fn decode_binary_schema(bytes: &[u8]) -> Result<CompiledSchema> {
    let mut bb = ByteReader::new(bytes);
    let def_count = bb.read_var_uint()? as usize;

    struct RawField {
        name: String,
        raw_type: i32,
        is_array: bool,
        id: u32,
    }
    struct RawDef {
        name: String,
        kind: DefKind,
        fields: Vec<RawField>,
    }

    let mut raw_defs = Vec::with_capacity(def_count);
    let mut by_name = HashMap::with_capacity(def_count);

    for i in 0..def_count {
        let name = bb.read_string_lossy()?;
        let kind_b = bb.read_byte()?;
        let kind = match kind_b {
            0 => DefKind::Enum,
            1 => DefKind::Struct,
            2 => DefKind::Message,
            other => bail!("Invalid Kiwi schema definition kind {}", other),
        };
        let field_count = bb.read_var_uint()? as usize;
        let mut fields = Vec::with_capacity(field_count);
        for _ in 0..field_count {
            let fname = bb.read_string_lossy()?;
            let raw_type = bb.read_var_int()?;
            let is_array = (bb.read_byte()? & 1) != 0;
            let id = bb.read_var_uint()?;
            fields.push(RawField {
                name: fname,
                raw_type,
                is_array,
                id,
            });
        }
        by_name.insert(name.clone(), i);
        raw_defs.push(RawDef { name, kind, fields });
    }

    let mut defs = Vec::with_capacity(def_count);
    for raw in &raw_defs {
        let mut fields = Vec::new();
        let mut by_id = HashMap::new();
        let mut enum_names = Vec::new();
        let mut enum_by_value = HashMap::new();

        if raw.kind == DefKind::Enum {
            for rf in &raw.fields {
                let idx = enum_names.len();
                enum_names.push(rf.name.clone());
                enum_by_value.insert(rf.id, idx);
            }
        } else {
            for rf in &raw.fields {
                let ftype = if rf.raw_type < 0 {
                    let nat = (!rf.raw_type) as usize;
                    match nat {
                        0 => FieldType::Bool,
                        1 => FieldType::Byte,
                        2 => FieldType::Int,
                        3 => FieldType::Uint,
                        4 => FieldType::Float,
                        5 => FieldType::String,
                        6 => FieldType::Int64,
                        7 => FieldType::Uint64,
                        _ => bail!("Unknown Kiwi native field type {}", rf.raw_type),
                    }
                } else {
                    let target_idx = rf.raw_type as usize;
                    if target_idx >= raw_defs.len() {
                        bail!("Invalid Kiwi type index {}", target_idx);
                    }
                    match raw_defs[target_idx].kind {
                        DefKind::Enum => FieldType::Enum(target_idx),
                        DefKind::Struct => FieldType::Struct(target_idx),
                        DefKind::Message => FieldType::Message(target_idx),
                    }
                };
                let is_blob_ref = ftype == FieldType::Uint && rf.name.ends_with("Blob");
                let is_key_str = ftype == FieldType::String && rf.name == "key";
                let fidx = fields.len();
                by_id.insert(rf.id, fidx);
                fields.push(CompiledField {
                    name: rf.name.clone(),
                    is_array: rf.is_array,
                    ftype,
                    is_blob_ref,
                    is_key_str,
                });
            }
        }

        defs.push(CompiledDef {
            name: raw.name.clone(),
            fields,
            by_id,
            enum_names,
            enum_by_value,
        });
    }

    let message_def_idx = *by_name
        .get("Message")
        .ok_or_else(|| anyhow::anyhow!("Kiwi schema missing Message definition"))?;
    let node_change_def_idx = *by_name
        .get("NodeChange")
        .ok_or_else(|| anyhow::anyhow!("Kiwi schema missing NodeChange definition"))?;

    Ok(CompiledSchema {
        guid_def_idx: by_name.get("GUID").copied(),
        message_def_idx,
        node_change_def_idx,
        defs,
    })
}

#[derive(Default)]
pub struct RefSink {
    pub ref_guids: Vec<(u32, u32)>,
    pub ref_keys: Vec<String>,
    pub ref_blobs: Vec<u32>,
}

pub fn scan_and_collect_refs(
    schema: &CompiledSchema,
    ftype: FieldType,
    is_blob_ref: bool,
    is_key_str: bool,
    bb: &mut ByteReader<'_>,
    sink: &mut RefSink,
) -> Result<()> {
    match ftype {
        FieldType::Bool | FieldType::Byte => {
            let _ = bb.read_byte()?;
        }
        FieldType::Int | FieldType::Enum(_) => {
            let _ = bb.read_var_uint()?;
        }
        FieldType::Uint => {
            let v = bb.read_var_uint()?;
            if is_blob_ref {
                sink.ref_blobs.push(v);
            }
        }
        FieldType::Float => {
            bb.skip_var_float()?;
        }
        FieldType::String => {
            if is_key_str {
                let s = bb.read_string_lossy()?;
                if !s.is_empty() {
                    sink.ref_keys.push(s);
                }
            } else {
                bb.skip_string()?;
            }
        }
        FieldType::Int64 | FieldType::Uint64 => {
            bb.skip_var_uint64()?;
        }
        FieldType::Struct(def_idx) => {
            if Some(def_idx) == schema.guid_def_idx {
                let sid = bb.read_var_uint()?;
                let lid = bb.read_var_uint()?;
                sink.ref_guids.push((sid, lid));
            } else {
                for f in &schema.defs[def_idx].fields {
                    scan_field_refs(schema, f, bb, sink)?;
                }
            }
        }
        FieldType::Message(def_idx) => loop {
            let fid = bb.read_var_uint()?;
            if fid == 0 {
                break;
            }
            let fidx = schema.defs[def_idx]
                .by_id
                .get(&fid)
                .copied()
                .ok_or_else(|| anyhow::anyhow!("Unknown field id {} in message {}", fid, schema.defs[def_idx].name))?;
            let f = &schema.defs[def_idx].fields[fidx];
            scan_field_refs(schema, f, bb, sink)?;
        },
    }
    Ok(())
}

pub fn scan_field_refs(
    schema: &CompiledSchema,
    field: &CompiledField,
    bb: &mut ByteReader<'_>,
    sink: &mut RefSink,
) -> Result<()> {
    if !field.is_array {
        return scan_and_collect_refs(schema, field.ftype, field.is_blob_ref, field.is_key_str, bb, sink);
    }
    if field.ftype == FieldType::Byte {
        return bb.skip_byte_array();
    }
    let len = bb.read_var_uint()? as usize;
    for _ in 0..len {
        scan_and_collect_refs(schema, field.ftype, field.is_blob_ref, field.is_key_str, bb, sink)?;
    }
    Ok(())
}

pub fn skip_value(schema: &CompiledSchema, ftype: FieldType, bb: &mut ByteReader<'_>) -> Result<()> {
    match ftype {
        FieldType::Bool | FieldType::Byte => {
            let _ = bb.read_byte()?;
        }
        FieldType::Int | FieldType::Uint | FieldType::Enum(_) => {
            let _ = bb.read_var_uint()?;
        }
        FieldType::Float => {
            bb.skip_var_float()?;
        }
        FieldType::String => {
            bb.skip_string()?;
        }
        FieldType::Int64 | FieldType::Uint64 => {
            bb.skip_var_uint64()?;
        }
        FieldType::Struct(def_idx) => {
            for f in &schema.defs[def_idx].fields {
                skip_field(schema, f, bb)?;
            }
        }
        FieldType::Message(def_idx) => loop {
            let fid = bb.read_var_uint()?;
            if fid == 0 {
                break;
            }
            let fidx = schema.defs[def_idx]
                .by_id
                .get(&fid)
                .copied()
                .ok_or_else(|| anyhow::anyhow!("Unknown field id {} in message {}", fid, schema.defs[def_idx].name))?;
            let f = &schema.defs[def_idx].fields[fidx];
            skip_field(schema, f, bb)?;
        },
    }
    Ok(())
}

pub fn skip_field(schema: &CompiledSchema, field: &CompiledField, bb: &mut ByteReader<'_>) -> Result<()> {
    if !field.is_array {
        return skip_value(schema, field.ftype, bb);
    }
    if field.ftype == FieldType::Byte {
        return bb.skip_byte_array();
    }
    let len = bb.read_var_uint()? as usize;
    for _ in 0..len {
        skip_value(schema, field.ftype, bb)?;
    }
    Ok(())
}

#[derive(Debug)]
pub struct ScannedNode {
    pub session_id: u32,
    pub local_id: u32,
    pub parent_guid: Option<(u32, u32)>,
    pub position: String,
    pub node_type: String,
    pub removed: bool,
    pub name: String,
    pub internal_only: bool,
    pub visible: bool,
    pub is_global_style_var: bool,
    pub key: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub text_chars: String,
    pub slice_start: u32,
    pub slice_len: u32,
    pub ref_guids: Vec<(u32, u32)>,
    pub ref_keys: Vec<String>,
    pub ref_blobs: Vec<u32>,
}

pub struct ScannedMessage {
    pub blobs: Vec<(u32, u32)>,
    pub nodes: Vec<ScannedNode>,
    pub header_fields_bytes: Vec<u8>,
    pub blobs_field_id: Option<u32>,
    pub node_changes_field_id: u32,
}

#[inline]
fn resolve_enum(def: &CompiledDef, val: u32) -> &str {
    if let Some(&idx) = def.enum_by_value.get(&val) {
        &def.enum_names[idx]
    } else if (val as usize) < def.enum_names.len() {
        &def.enum_names[val as usize]
    } else {
        "UNKNOWN"
    }
}

fn read_guid_struct(bb: &mut ByteReader<'_>) -> Result<(u32, u32)> {
    let sid = bb.read_var_uint()?;
    let lid = bb.read_var_uint()?;
    Ok((sid, lid))
}

fn scan_text_data(
    schema: &CompiledSchema,
    def_idx: usize,
    bb: &mut ByteReader<'_>,
    sink: &mut RefSink,
) -> Result<String> {
    let mut chars = String::new();
    let def = &schema.defs[def_idx];
    loop {
        let fid = bb.read_var_uint()?;
        if fid == 0 {
            break;
        }
        let fidx = def
            .by_id
            .get(&fid)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("Unknown TextData field {}", fid))?;
        let f = &def.fields[fidx];
        if f.name == "characters" && f.ftype == FieldType::String && !f.is_array {
            let s = bb.read_string_slice()?;
            if !s.is_empty() {
                chars = s.chars().take(160).collect();
            }
        } else {
            scan_field_refs(schema, f, bb, sink)?;
        }
    }
    Ok(chars)
}

fn scan_one_node_change(schema: &CompiledSchema, bb: &mut ByteReader<'_>) -> Result<ScannedNode> {
    let slice_start = bb.offset;
    let nc_def = &schema.defs[schema.node_change_def_idx];

    let mut session_id = 0u32;
    let mut local_id = 0u32;
    let mut has_guid = false;
    let mut parent_guid: Option<(u32, u32)> = None;
    let mut position = String::new();
    let mut node_type = String::from("UNKNOWN");
    let mut removed = false;
    let mut name = String::new();
    let mut internal_only = false;
    let mut visible = true;
    let mut is_style = false;
    let mut key = String::new();
    let mut x = 0.0f32;
    let mut y = 0.0f32;
    let mut w = 0.0f32;
    let mut h = 0.0f32;
    let mut text_chars = String::new();
    let mut sink = RefSink::default();

    loop {
        let fid = bb.read_var_uint()?;
        if fid == 0 {
            break;
        }
        let fidx = nc_def
            .by_id
            .get(&fid)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("Unknown NodeChange field {}", fid))?;
        let f = &nc_def.fields[fidx];

        match f.name.as_str() {
            "guid" if !f.is_array => {
                let (sid, lid) = read_guid_struct(bb)?;
                session_id = sid;
                local_id = lid;
                has_guid = true;
            }
            "parentIndex" if !f.is_array => {
                let (psid, plid) = read_guid_struct(bb)?;
                let pos = bb.read_string_lossy()?;
                parent_guid = Some((psid, plid));
                position = pos;
            }
            "phase" if !f.is_array => {
                if let FieldType::Enum(eidx) = f.ftype {
                    let val = bb.read_var_uint()?;
                    if resolve_enum(&schema.defs[eidx], val) == "REMOVED" {
                        removed = true;
                    }
                } else {
                    skip_field(schema, f, bb)?;
                }
            }
            "type" if !f.is_array => {
                if let FieldType::Enum(eidx) = f.ftype {
                    let val = bb.read_var_uint()?;
                    node_type = resolve_enum(&schema.defs[eidx], val).to_string();
                } else {
                    skip_field(schema, f, bb)?;
                }
            }
            "name" if !f.is_array => {
                name = bb.read_string_lossy()?;
            }
            "internalOnly" if !f.is_array => {
                internal_only = bb.read_byte()? != 0;
            }
            "visible" if !f.is_array => {
                visible = bb.read_byte()? != 0;
            }
            "styleType" if !f.is_array => {
                is_style = true;
                let _ = bb.read_var_uint()?;
            }
            "key" if !f.is_array && f.ftype == FieldType::String => {
                key = bb.read_string_lossy()?;
            }
            "size" if !f.is_array => {
                w = bb.read_var_float()?;
                h = bb.read_var_float()?;
            }
            "transform" if !f.is_array => {
                let _v00 = bb.read_var_float()?;
                let _v01 = bb.read_var_float()?;
                let v02 = bb.read_var_float()?;
                let _v10 = bb.read_var_float()?;
                let _v11 = bb.read_var_float()?;
                let v12 = bb.read_var_float()?;
                x = v02;
                y = v12;
            }
            "textData" if !f.is_array => {
                if let FieldType::Message(td_idx) = f.ftype {
                    text_chars = scan_text_data(schema, td_idx, bb, &mut sink)?;
                } else {
                    scan_field_refs(schema, f, bb, &mut sink)?;
                }
            }
            _ => {
                scan_field_refs(schema, f, bb, &mut sink)?;
            }
        }
    }

    let slice_end = bb.offset;
    let trimmed_name = name.trim();
    let final_name = if !trimmed_name.is_empty() {
        trimmed_name.to_string()
    } else if has_guid {
        node_type.clone()
    } else {
        "UNKNOWN".to_string()
    };

    let is_global_style_var = is_style || node_type == "VARIABLE" || node_type == "VARIABLE_SET";

    Ok(ScannedNode {
        session_id,
        local_id,
        parent_guid,
        position,
        node_type,
        removed,
        name: final_name,
        internal_only,
        visible,
        is_global_style_var,
        key,
        x,
        y,
        w,
        h,
        text_chars,
        slice_start: slice_start as u32,
        slice_len: (slice_end - slice_start) as u32,
        ref_guids: sink.ref_guids,
        ref_keys: sink.ref_keys,
        ref_blobs: sink.ref_blobs,
    })
}

pub fn scan_canvas_message(schema: &CompiledSchema, data_raw: &[u8]) -> Result<ScannedMessage> {
    let msg_def = &schema.defs[schema.message_def_idx];
    let mut bb = ByteReader::new(data_raw);

    let mut blobs = Vec::new();
    let mut nodes = Vec::new();
    let mut header_fields_bytes = Vec::new();
    let mut blobs_field_id = None;
    let mut node_changes_field_id = 4u32;

    loop {
        let fid_offset = bb.offset;
        let fid = bb.read_var_uint()?;
        if fid == 0 {
            break;
        }
        let fidx = msg_def
            .by_id
            .get(&fid)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("Unknown Message field {}", fid))?;
        let f = &msg_def.fields[fidx];

        if f.name == "nodeChanges" && f.is_array {
            node_changes_field_id = fid;
            let count = bb.read_var_uint()? as usize;
            nodes.reserve(count);
            for _ in 0..count {
                nodes.push(scan_one_node_change(schema, &mut bb)?);
            }
        } else if f.name == "blobs" && f.is_array {
            blobs_field_id = Some(fid);
            let count = bb.read_var_uint()? as usize;
            blobs.reserve(count);
            for _ in 0..count {
                let b_start = bb.offset;
                bb.skip_byte_array()?;
                let b_end = bb.offset;
                blobs.push((b_start as u32, (b_end - b_start) as u32));
            }
        } else {
            skip_field(schema, f, &mut bb)?;
            let f_end = bb.offset;
            header_fields_bytes.extend_from_slice(&data_raw[fid_offset..f_end]);
        }
    }

    Ok(ScannedMessage {
        blobs,
        nodes,
        header_fields_bytes,
        blobs_field_id,
        node_changes_field_id,
    })
}
