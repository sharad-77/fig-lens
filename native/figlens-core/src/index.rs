use anyhow::{bail, Result};
use memmap2::Mmap;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use crate::container::{
    build_subset_fig_kiwi, compute_doc_key, extract_fig_archive, ImageManifestEntry,
};
use crate::kiwi::{decode_binary_schema, scan_canvas_message, ScannedMessage};

pub const RUST_INDEX_MAGIC: &[u8; 8] = b"FLIDX002";
pub const RUST_INDEX_VERSION: u32 = 2;
pub const JS_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SummaryScreen {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(rename = "pageId")]
    pub page_id: String,
    #[serde(rename = "pageName")]
    pub page_name: String,
    #[serde(rename = "sectionId")]
    pub section_id: Option<String>,
    #[serde(rename = "sectionName")]
    pub section_name: Option<String>,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(rename = "nodeCount")]
    pub node_count: u32,
    #[serde(rename = "directChildren")]
    pub direct_children: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SummarySection {
    pub id: String,
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(rename = "screenIds")]
    pub screen_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PageBounds {
    #[serde(rename = "minX")]
    pub min_x: f64,
    #[serde(rename = "minY")]
    pub min_y: f64,
    #[serde(rename = "maxX")]
    pub max_x: f64,
    #[serde(rename = "maxY")]
    pub max_y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SummaryPage {
    pub id: String,
    pub name: String,
    #[serde(rename = "internalOnly")]
    pub internal_only: bool,
    #[serde(rename = "nodeCount")]
    pub node_count: u32,
    #[serde(rename = "topLevelCount")]
    pub top_level_count: usize,
    #[serde(rename = "screenCount")]
    pub screen_count: usize,
    pub bounds: Option<PageBounds>,
    pub sections: Vec<SummarySection>,
    pub screens: Vec<SummaryScreen>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SummaryDoc {
    pub pages: Vec<SummaryPage>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocStats {
    #[serde(rename = "totalNodes")]
    pub total_nodes: usize,
    #[serde(rename = "totalPages")]
    pub total_pages: usize,
    #[serde(rename = "visiblePages")]
    pub visible_pages: usize,
    #[serde(rename = "totalScreens")]
    pub total_screens: usize,
    #[serde(rename = "totalImages")]
    pub total_images: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocMeta {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(rename = "rustIndexVersion")]
    pub rust_index_version: u32,
    #[serde(rename = "docKey")]
    pub doc_key: String,
    #[serde(rename = "filePath")]
    pub file_path: String,
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "fileSize")]
    pub file_size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: f64,
    #[serde(rename = "indexedAt")]
    pub indexed_at: String,
    #[serde(rename = "figKiwiVersion")]
    pub fig_kiwi_version: u32,
    pub stats: DocStats,
}

#[derive(Clone, Debug)]
pub struct NodeRec {
    pub session_id: u32,
    pub local_id: u32,
    pub parent_idx: u32,
    pub type_id: u16,
    pub vis: bool,
    pub internal_only: bool,
    pub removed: bool,
    pub is_global_style_var: bool,
    pub is_screen: bool,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub name_off: u32,
    pub name_len: u32,
    pub txt_off: u32,
    pub txt_len: u32,
    pub slice_start: u32,
    pub slice_len: u32,
    pub child_start: u32,
    pub child_count: u32,
    pub ref_guid_start: u32,
    pub ref_guid_count: u32,
    pub ref_key_start: u32,
    pub ref_key_count: u32,
    pub ref_blob_start: u32,
    pub ref_blob_count: u32,
    pub desc_count: u32,
}

impl NodeRec {
    #[inline]
    pub fn guid_key(&self) -> u64 {
        ((self.session_id as u64) << 32) | (self.local_id as u64)
    }

    #[inline]
    pub fn id_string(&self) -> String {
        format!("{}:{}", self.session_id, self.local_id)
    }

    #[inline]
    fn flags_byte(&self) -> u8 {
        (if self.vis { 1 } else { 0 })
            | (if self.internal_only { 2 } else { 0 })
            | (if self.removed { 4 } else { 0 })
            | (if self.is_global_style_var { 8 } else { 0 })
            | (if self.is_screen { 16 } else { 0 })
    }
}

pub struct LoadedDocument {
    pub doc_key: String,
    pub meta: DocMeta,
    pub summary: SummaryDoc,
    pub images_manifest: HashMap<String, ImageManifestEntry>,
    pub fig_kiwi_version: u32,
    pub is_board: bool,
    pub node_changes_field_id: u32,
    pub blobs_field_id: Option<u32>,
    pub header_fields_bytes: Vec<u8>,
    pub schema_deflated: Vec<u8>,
    pub type_names: Vec<String>,
    pub blobs: Vec<(u32, u32)>,
    pub nodes: Vec<NodeRec>,
    pub children_flat: Vec<u32>,
    pub ref_guids_flat: Vec<(u32, u32)>,
    pub ref_keys_flat: Vec<(u32, u32)>,
    pub ref_blobs_flat: Vec<u32>,
    pub strings_pool: Vec<u8>,
    pub guid_to_idx: HashMap<u64, u32>,
    pub key_to_idx: HashMap<String, u32>,
    pub global_style_vars: Vec<u32>,
    pub screen_meta_by_id: HashMap<String, SummaryScreen>,
    pub canvas_mmap: Mmap,
}

#[inline]
pub fn parse_guid_str(s: &str) -> Option<(u32, u32)> {
    let mut parts = s.split(':');
    let a = parts.next()?.parse::<u32>().ok()?;
    let b = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((a, b))
}

#[inline]
pub fn guid_u64(session: u32, local: u32) -> u64 {
    ((session as u64) << 32) | (local as u64)
}

#[inline]
fn round2(v: f32) -> f64 {
    ((v as f64) * 100.0).round() / 100.0
}

fn push_str_pool(pool: &mut Vec<u8>, s: &str) -> (u32, u32) {
    if s.is_empty() {
        return (0, 0);
    }
    let off = pool.len() as u32;
    pool.extend_from_slice(s.as_bytes());
    (off, s.len() as u32)
}

#[inline]
fn pool_str(pool: &[u8], off: u32, len: u32) -> &str {
    if len == 0 {
        return "";
    }
    let start = off as usize;
    let end = start + (len as usize);
    std::str::from_utf8(&pool[start..end]).unwrap_or("")
}

pub fn doc_cache_paths(cache_root: &Path, doc_key: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, PathBuf, PathBuf, PathBuf) {
    let dir = cache_root.join("docs").join(doc_key);
    let rust_dir = dir.join("rust");
    let index_path = rust_dir.join("index.bin");
    let canvas_raw_path = rust_dir.join("canvas.raw");
    let meta_path = dir.join("meta.json");
    let summary_path = dir.join("summary.json");
    let images_manifest_path = dir.join("images-manifest.json");
    (
        dir,
        rust_dir,
        index_path,
        canvas_raw_path,
        meta_path,
        summary_path,
        images_manifest_path,
    )
}

fn iso_now_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil-from-days algorithm
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, min, sec
    )
}

fn build_index_from_scanned(
    scanned: ScannedMessage,
    fig_kiwi_version: u32,
    _is_board: bool,
    _schema_deflated: Vec<u8>,
    doc_key: String,
    file_path: String,
    file_name: String,
    file_size: u64,
    mtime_ms: f64,
    images_count: usize,
) -> Result<(
    DocMeta,
    SummaryDoc,
    Vec<String>,
    Vec<NodeRec>,
    Vec<u32>,
    Vec<(u32, u32)>,
    Vec<(u32, u32)>,
    Vec<u32>,
    Vec<u8>,
    Vec<(u32, u32, u32)>,
    Vec<(u32, u32)>,
    Vec<u8>,
)> {
    let mut type_names: Vec<String> = Vec::new();
    let mut type_map: HashMap<String, u16> = HashMap::new();
    let mut intern_type = |t: &str| -> u16 {
        if let Some(&id) = type_map.get(t) {
            id
        } else {
            let id = type_names.len() as u16;
            type_names.push(t.to_string());
            type_map.insert(t.to_string(), id);
            id
        }
    };

    let count = scanned.nodes.len();
    let mut strings_pool: Vec<u8> = Vec::with_capacity(count * 24);
    let mut nodes: Vec<NodeRec> = Vec::with_capacity(count);
    let mut ref_guids_flat: Vec<(u32, u32)> = Vec::new();
    let mut ref_keys_flat: Vec<(u32, u32)> = Vec::new();
    let mut ref_blobs_flat: Vec<u32> = Vec::new();
    let mut guid_to_idx: HashMap<u64, u32> = HashMap::with_capacity(count);
    let mut key_entries: Vec<(u32, u32, u32)> = Vec::new();

    // First pass: materialize compact NodeRecs + map guid -> idx
    let mut positions: Vec<String> = Vec::with_capacity(count);
    let mut parent_guids: Vec<Option<(u32, u32)>> = Vec::with_capacity(count);

    for (idx, sn) in scanned.nodes.into_iter().enumerate() {
        let tid = intern_type(&sn.node_type);
        let (name_off, name_len) = push_str_pool(&mut strings_pool, &sn.name);
        let (txt_off, txt_len) = push_str_pool(&mut strings_pool, &sn.text_chars);

        let ref_guid_start = ref_guids_flat.len() as u32;
        let ref_guid_count = sn.ref_guids.len() as u32;
        ref_guids_flat.extend(sn.ref_guids);

        let ref_key_start = ref_keys_flat.len() as u32;
        let ref_key_count = sn.ref_keys.len() as u32;
        for rk in sn.ref_keys {
            let (ko, kl) = push_str_pool(&mut strings_pool, &rk);
            ref_keys_flat.push((ko, kl));
        }

        let ref_blob_start = ref_blobs_flat.len() as u32;
        let ref_blob_count = sn.ref_blobs.len() as u32;
        ref_blobs_flat.extend(sn.ref_blobs);

        if !sn.key.is_empty() && !sn.removed {
            let (ko, kl) = push_str_pool(&mut strings_pool, &sn.key);
            key_entries.push((ko, kl, idx as u32));
        }

        let gkey = guid_u64(sn.session_id, sn.local_id);
        if !sn.removed || !guid_to_idx.contains_key(&gkey) {
            guid_to_idx.insert(gkey, idx as u32);
        }

        nodes.push(NodeRec {
            session_id: sn.session_id,
            local_id: sn.local_id,
            parent_idx: u32::MAX,
            type_id: tid,
            vis: sn.visible,
            internal_only: sn.internal_only,
            removed: sn.removed,
            is_global_style_var: sn.is_global_style_var,
            is_screen: false,
            x: sn.x,
            y: sn.y,
            w: sn.w,
            h: sn.h,
            name_off,
            name_len,
            txt_off,
            txt_len,
            slice_start: sn.slice_start,
            slice_len: sn.slice_len,
            child_start: 0,
            child_count: 0,
            ref_guid_start,
            ref_guid_count,
            ref_key_start,
            ref_key_count,
            ref_blob_start,
            ref_blob_count,
            desc_count: 1,
        });
        positions.push(sn.position);
        parent_guids.push(sn.parent_guid);
    }

    // Link parents & group active children by parent_idx
    let mut raw_children: HashMap<u32, Vec<u32>> = HashMap::new();
    for idx in 0..nodes.len() {
        if let Some((ps, pl)) = parent_guids[idx] {
            if let Some(&pidx) = guid_to_idx.get(&guid_u64(ps, pl)) {
                nodes[idx].parent_idx = pidx;
                if !nodes[idx].removed {
                    raw_children.entry(pidx).or_default().push(idx as u32);
                }
            }
        }
    }

    let mut children_flat: Vec<u32> = Vec::with_capacity(nodes.len());
    for (pidx, mut ch) in raw_children {
        ch.sort_by(|&a, &b| positions[a as usize].cmp(&positions[b as usize]));
        let start = children_flat.len() as u32;
        let len = ch.len() as u32;
        children_flat.extend(ch);
        nodes[pidx as usize].child_start = start;
        nodes[pidx as usize].child_count = len;
    }

    // Compute iterative desc_count for document root & all active subtrees
    let doc_idx = guid_to_idx.get(&guid_u64(0, 0)).copied();
    if let Some(root_idx) = doc_idx {
        let mut stack: Vec<u32> = vec![root_idx];
        let mut order: Vec<u32> = Vec::with_capacity(nodes.len());
        let mut visited = vec![false; nodes.len()];
        while let Some(cur) = stack.pop() {
            let cu = cur as usize;
            if visited[cu] {
                continue;
            }
            visited[cu] = true;
            order.push(cur);
            let cs = nodes[cu].child_start as usize;
            let cc = nodes[cu].child_count as usize;
            for &cid in &children_flat[cs..cs + cc] {
                stack.push(cid);
            }
        }
        for &id in order.iter().rev() {
            let iu = id as usize;
            let cs = nodes[iu].child_start as usize;
            let cc = nodes[iu].child_count as usize;
            let mut total = 1u32;
            for &cid in &children_flat[cs..cs + cc] {
                total = total.saturating_add(nodes[cid as usize].desc_count);
            }
            nodes[iu].desc_count = total;
        }
    }

    // Build SummaryDoc cleanly
    let mut pages = Vec::new();
    let mut total_screens = 0usize;
    let active_nodes_count = nodes.iter().filter(|n| !n.removed).count();

    let doc_children: Vec<u32> = if let Some(ri) = doc_idx {
        let r = &nodes[ri as usize];
        let cs = r.child_start as usize;
        let cc = r.child_count as usize;
        children_flat[cs..cs + cc].to_vec()
    } else {
        Vec::new()
    };

    for page_idx in doc_children {
        let p_internal_only;
        let p_desc_count;
        let page_id_str;
        let page_name;
        let top_ids;
        {
            let pnode = &nodes[page_idx as usize];
            if type_names[pnode.type_id as usize] != "CANVAS" || pnode.removed {
                continue;
            }
            p_internal_only = pnode.internal_only;
            p_desc_count = pnode.desc_count;
            page_id_str = pnode.id_string();
            page_name = pool_str(&strings_pool, pnode.name_off, pnode.name_len).to_string();
            let p_cs = pnode.child_start as usize;
            let p_cc = pnode.child_count as usize;
            top_ids = children_flat[p_cs..p_cs + p_cc].to_vec();
        }

        let mut screens = Vec::new();
        let mut sections = Vec::new();
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;

        for tid in &top_ids {
            let tnode = nodes[*tid as usize].clone();
            if !tnode.vis || tnode.removed {
                continue;
            }
            let ttype = type_names[tnode.type_id as usize].clone();
            let tname = pool_str(&strings_pool, tnode.name_off, tnode.name_len).to_string();
            let tid_str = tnode.id_string();

            if ttype == "SECTION" {
                let s_cs = tnode.child_start as usize;
                let s_cc = tnode.child_count as usize;
                let sec_children = children_flat[s_cs..s_cs + s_cc].to_vec();
                let mut sec_screen_ids = Vec::new();

                for sid in &sec_children {
                    let snode = &mut nodes[*sid as usize];
                    if !snode.vis || snode.removed {
                        continue;
                    }
                    snode.is_screen = true;
                    let sx = round2(tnode.x + snode.x);
                    let sy = round2(tnode.y + snode.y);
                    let sw = round2(snode.w);
                    let sh = round2(snode.h);
                    let s_id_str = snode.id_string();
                    min_x = min_x.min(sx);
                    min_y = min_y.min(sy);
                    max_x = max_x.max(sx + sw);
                    max_y = max_y.max(sy + sh);

                    sec_screen_ids.push(s_id_str.clone());
                    screens.push(SummaryScreen {
                        id: s_id_str,
                        name: pool_str(&strings_pool, snode.name_off, snode.name_len).to_string(),
                        node_type: type_names[snode.type_id as usize].clone(),
                        page_id: page_id_str.clone(),
                        page_name: page_name.clone(),
                        section_id: Some(tid_str.clone()),
                        section_name: Some(tname.clone()),
                        x: sx,
                        y: sy,
                        width: sw,
                        height: sh,
                        node_count: snode.desc_count,
                        direct_children: snode.child_count as usize,
                    });
                }

                let tx = round2(tnode.x);
                let ty = round2(tnode.y);
                let tw = round2(tnode.w);
                let th = round2(tnode.h);
                min_x = min_x.min(tx);
                min_y = min_y.min(ty);
                max_x = max_x.max(tx + tw);
                max_y = max_y.max(ty + th);

                if sec_screen_ids.is_empty() {
                    nodes[*tid as usize].is_screen = true;
                    screens.push(SummaryScreen {
                        id: tid_str.clone(),
                        name: tname.clone(),
                        node_type: ttype,
                        page_id: page_id_str.clone(),
                        page_name: page_name.clone(),
                        section_id: None,
                        section_name: None,
                        x: tx,
                        y: ty,
                        width: tw,
                        height: th,
                        node_count: tnode.desc_count,
                        direct_children: sec_children.len(),
                    });
                }

                sections.push(SummarySection {
                    id: tid_str,
                    name: tname,
                    x: tx,
                    y: ty,
                    width: tw,
                    height: th,
                    screen_ids: sec_screen_ids,
                });
            } else {
                nodes[*tid as usize].is_screen = true;
                let tx = round2(tnode.x);
                let ty = round2(tnode.y);
                let tw = round2(tnode.w);
                let th = round2(tnode.h);
                min_x = min_x.min(tx);
                min_y = min_y.min(ty);
                max_x = max_x.max(tx + tw);
                max_y = max_y.max(ty + th);

                screens.push(SummaryScreen {
                    id: tid_str,
                    name: tname,
                    node_type: ttype,
                    page_id: page_id_str.clone(),
                    page_name: page_name.clone(),
                    section_id: None,
                    section_name: None,
                    x: tx,
                    y: ty,
                    width: tw,
                    height: th,
                    node_count: tnode.desc_count,
                    direct_children: tnode.child_count as usize,
                });
            }
        }

        let bounds = if min_x.is_finite() && max_x.is_finite() {
            Some(PageBounds {
                min_x,
                min_y,
                max_x,
                max_y,
                width: ((max_x - min_x) * 100.0).round() / 100.0,
                height: ((max_y - min_y) * 100.0).round() / 100.0,
            })
        } else {
            None
        };

        total_screens += screens.len();
        pages.push(SummaryPage {
            id: page_id_str,
            name: page_name,
            internal_only: p_internal_only,
            node_count: p_desc_count,
            top_level_count: top_ids.len(),
            screen_count: screens.len(),
            bounds,
            sections,
            screens,
        });
    }

    let visible_pages = pages.iter().filter(|p| !p.internal_only).count();
    let stats = DocStats {
        total_nodes: active_nodes_count,
        total_pages: pages.len(),
        visible_pages,
        total_screens,
        total_images: images_count,
    };

    let meta = DocMeta {
        schema_version: JS_SCHEMA_VERSION,
        rust_index_version: RUST_INDEX_VERSION,
        doc_key,
        file_path,
        file_name,
        file_size,
        mtime_ms,
        indexed_at: iso_now_utc(),
        fig_kiwi_version,
        stats,
    };

    Ok((
        meta,
        SummaryDoc { pages },
        type_names,
        nodes,
        children_flat,
        ref_guids_flat,
        ref_keys_flat,
        ref_blobs_flat,
        strings_pool,
        key_entries,
        scanned.blobs,
        scanned.header_fields_bytes,
    ))
}

struct BinWriter(BufWriter<File>);
impl BinWriter {
    #[inline]
    fn write_u8(&mut self, v: u8) -> Result<()> {
        self.0.write_all(&[v])?;
        Ok(())
    }
    #[inline]
    fn write_u16(&mut self, v: u16) -> Result<()> {
        self.0.write_all(&v.to_le_bytes())?;
        Ok(())
    }
    #[inline]
    fn write_u32(&mut self, v: u32) -> Result<()> {
        self.0.write_all(&v.to_le_bytes())?;
        Ok(())
    }
    #[inline]
    fn write_f32(&mut self, v: f32) -> Result<()> {
        self.0.write_all(&v.to_le_bytes())?;
        Ok(())
    }
    #[inline]
    fn write_blob(&mut self, b: &[u8]) -> Result<()> {
        self.write_u32(b.len() as u32)?;
        self.0.write_all(b)?;
        Ok(())
    }
}

struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}
impl<'a> BinReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    #[inline]
    fn read_u8(&mut self) -> Result<u8> {
        if self.pos >= self.data.len() {
            bail!("Unexpected EOF in index.bin");
        }
        let v = self.data[self.pos];
        self.pos += 1;
        Ok(v)
    }
    #[inline]
    fn read_u16(&mut self) -> Result<u16> {
        if self.pos + 2 > self.data.len() {
            bail!("Unexpected EOF in index.bin");
        }
        let v = u16::from_le_bytes([self.data[self.pos], self.data[self.pos + 1]]);
        self.pos += 2;
        Ok(v)
    }
    #[inline]
    fn read_u32(&mut self) -> Result<u32> {
        if self.pos + 4 > self.data.len() {
            bail!("Unexpected EOF in index.bin");
        }
        let v = u32::from_le_bytes([
            self.data[self.pos],
            self.data[self.pos + 1],
            self.data[self.pos + 2],
            self.data[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }
    #[inline]
    fn read_f32(&mut self) -> Result<f32> {
        Ok(f32::from_bits(self.read_u32()?))
    }
    #[inline]
    fn read_blob(&mut self) -> Result<Vec<u8>> {
        let len = self.read_u32()? as usize;
        if self.pos + len > self.data.len() {
            bail!("Unexpected EOF reading blob in index.bin");
        }
        let out = self.data[self.pos..self.pos + len].to_vec();
        self.pos += len;
        Ok(out)
    }
}

fn write_binary_index(
    index_path: &Path,
    fig_kiwi_version: u32,
    is_board: bool,
    node_changes_field_id: u32,
    blobs_field_id: Option<u32>,
    header_fields_bytes: &[u8],
    schema_deflated: &[u8],
    type_names: &[String],
    blobs: &[(u32, u32)],
    nodes: &[NodeRec],
    children_flat: &[u32],
    ref_guids_flat: &[(u32, u32)],
    ref_keys_flat: &[(u32, u32)],
    ref_blobs_flat: &[u32],
    key_entries: &[(u32, u32, u32)],
    strings_pool: &[u8],
) -> Result<()> {
    let tmp = index_path.with_extension("bin.tmp");
    {
        let file = File::create(&tmp)?;
        let mut w = BinWriter(BufWriter::with_capacity(1 << 20, file));
        w.0.write_all(RUST_INDEX_MAGIC)?;
        w.write_u32(fig_kiwi_version)?;
        w.write_u8(if is_board { 1 } else { 0 })?;
        w.write_u32(node_changes_field_id)?;
        w.write_u32(blobs_field_id.unwrap_or(u32::MAX))?;
        w.write_blob(header_fields_bytes)?;
        w.write_blob(schema_deflated)?;

        w.write_u32(type_names.len() as u32)?;
        for t in type_names {
            w.write_blob(t.as_bytes())?;
        }

        w.write_u32(blobs.len() as u32)?;
        for &(bo, bl) in blobs {
            w.write_u32(bo)?;
            w.write_u32(bl)?;
        }

        w.write_u32(nodes.len() as u32)?;
        for n in nodes {
            w.write_u32(n.session_id)?;
            w.write_u32(n.local_id)?;
            w.write_u32(n.parent_idx)?;
            w.write_u16(n.type_id)?;
            w.write_u8(n.flags_byte())?;
            w.write_f32(n.x)?;
            w.write_f32(n.y)?;
            w.write_f32(n.w)?;
            w.write_f32(n.h)?;
            w.write_u32(n.name_off)?;
            w.write_u32(n.name_len)?;
            w.write_u32(n.txt_off)?;
            w.write_u32(n.txt_len)?;
            w.write_u32(n.slice_start)?;
            w.write_u32(n.slice_len)?;
            w.write_u32(n.child_start)?;
            w.write_u32(n.child_count)?;
            w.write_u32(n.ref_guid_start)?;
            w.write_u32(n.ref_guid_count)?;
            w.write_u32(n.ref_key_start)?;
            w.write_u32(n.ref_key_count)?;
            w.write_u32(n.ref_blob_start)?;
            w.write_u32(n.ref_blob_count)?;
            w.write_u32(n.desc_count)?;
        }

        w.write_u32(children_flat.len() as u32)?;
        for &c in children_flat {
            w.write_u32(c)?;
        }

        w.write_u32(ref_guids_flat.len() as u32)?;
        for &(s, l) in ref_guids_flat {
            w.write_u32(s)?;
            w.write_u32(l)?;
        }

        w.write_u32(ref_keys_flat.len() as u32)?;
        for &(o, l) in ref_keys_flat {
            w.write_u32(o)?;
            w.write_u32(l)?;
        }

        w.write_u32(ref_blobs_flat.len() as u32)?;
        for &b in ref_blobs_flat {
            w.write_u32(b)?;
        }

        w.write_u32(key_entries.len() as u32)?;
        for &(ko, kl, idx) in key_entries {
            w.write_u32(ko)?;
            w.write_u32(kl)?;
            w.write_u32(idx)?;
        }

        w.write_blob(strings_pool)?;
        w.0.flush()?;
    }
    fs::rename(&tmp, index_path)?;
    Ok(())
}

fn write_json_atomic<T: Serialize>(path: &Path, val: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let f = File::create(&tmp)?;
    serde_json::to_writer(BufWriter::new(f), val)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn open_or_index_document(
    fig_path: &Path,
    cache_root: &Path,
    explicit_doc_key: Option<&str>,
    file_size: u64,
    mtime_ms: f64,
) -> Result<(LoadedDocument, bool)> {
    let resolved = fs::canonicalize(fig_path).unwrap_or_else(|_| fig_path.to_path_buf());
    let doc_key = explicit_doc_key
        .map(|s| s.to_string())
        .unwrap_or_else(|| compute_doc_key(&resolved, file_size, mtime_ms.trunc() as u64, JS_SCHEMA_VERSION));

    let (dir, rust_dir, index_path, canvas_raw_path, meta_path, summary_path, images_manifest_path) =
        doc_cache_paths(cache_root, &doc_key);

    if index_path.exists() && canvas_raw_path.exists() && meta_path.exists() && summary_path.exists() {
        if let Ok(meta) = serde_json::from_slice::<DocMeta>(&fs::read(&meta_path)?) {
            if meta.rust_index_version == RUST_INDEX_VERSION
                && meta.file_size == file_size
                && meta.mtime_ms.trunc() as u64 == mtime_ms.trunc() as u64
            {
                if let Ok(doc) = load_from_rust_cache(
                    doc_key.clone(),
                    meta,
                    &index_path,
                    &canvas_raw_path,
                    &summary_path,
                    &images_manifest_path,
                ) {
                    return Ok((doc, true));
                }
            }
        }
    }

    fs::create_dir_all(&rust_dir)?;
    fs::create_dir_all(dir.join("images"))?;
    fs::create_dir_all(dir.join("renders"))?;
    fs::create_dir_all(dir.join("screens"))?;
    let thumbnail_path = dir.join("thumbnail.png");

    let extracted = extract_fig_archive(fig_path, &dir.join("images"), &thumbnail_path)?;

    // Write canvas.raw atomically
    let tmp_canvas = canvas_raw_path.with_extension("raw.tmp");
    fs::write(&tmp_canvas, &extracted.canvas_raw)?;
    fs::rename(&tmp_canvas, &canvas_raw_path)?;

    let compiled_schema = decode_binary_schema(&extracted.schema_raw)?;
    let scanned = scan_canvas_message(&compiled_schema, &extracted.canvas_raw)?;

    let images_manifest = extracted.images_manifest;
    write_json_atomic(&images_manifest_path, &images_manifest)?;

    let file_name = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("design.fig")
        .to_string();

    let nc_fid = scanned.node_changes_field_id;
    let b_fid = scanned.blobs_field_id;

    let (
        meta,
        summary,
        type_names,
        nodes,
        children_flat,
        ref_guids_flat,
        ref_keys_flat,
        ref_blobs_flat,
        strings_pool,
        key_entries,
        blobs,
        header_fields_bytes,
    ) = build_index_from_scanned(
        scanned,
        extracted.version,
        extracted.is_board,
        extracted.schema_deflated.clone(),
        doc_key.clone(),
        resolved.to_string_lossy().into_owned(),
        file_name,
        file_size,
        mtime_ms,
        images_manifest.len(),
    )?;

    write_binary_index(
        &index_path,
        extracted.version,
        extracted.is_board,
        nc_fid,
        b_fid,
        &header_fields_bytes,
        &extracted.schema_deflated,
        &type_names,
        &blobs,
        &nodes,
        &children_flat,
        &ref_guids_flat,
        &ref_keys_flat,
        &ref_blobs_flat,
        &key_entries,
        &strings_pool,
    )?;

    write_json_atomic(&summary_path, &summary)?;
    write_json_atomic(&meta_path, &meta)?;

    let doc = build_loaded_doc(
        doc_key,
        meta,
        summary,
        images_manifest,
        extracted.version,
        extracted.is_board,
        nc_fid,
        b_fid,
        header_fields_bytes,
        extracted.schema_deflated,
        type_names,
        blobs,
        nodes,
        children_flat,
        ref_guids_flat,
        ref_keys_flat,
        ref_blobs_flat,
        key_entries,
        strings_pool,
        &canvas_raw_path,
    )?;

    Ok((doc, false))
}

fn load_from_rust_cache(
    doc_key: String,
    meta: DocMeta,
    index_path: &Path,
    canvas_raw_path: &Path,
    summary_path: &Path,
    images_manifest_path: &Path,
) -> Result<LoadedDocument> {
    let summary: SummaryDoc = serde_json::from_slice(&fs::read(summary_path)?)?;
    let images_manifest: HashMap<String, ImageManifestEntry> = if images_manifest_path.exists() {
        serde_json::from_slice(&fs::read(images_manifest_path)?).unwrap_or_default()
    } else {
        HashMap::new()
    };

    let idx_bytes = fs::read(index_path)?;
    if idx_bytes.len() < 8 || &idx_bytes[0..8] != RUST_INDEX_MAGIC {
        bail!("Invalid index.bin magic");
    }
    let mut r = BinReader::new(&idx_bytes[8..]);
    let fig_kiwi_version = r.read_u32()?;
    let is_board = r.read_u8()? != 0;
    let node_changes_field_id = r.read_u32()?;
    let raw_bfid = r.read_u32()?;
    let blobs_field_id = if raw_bfid == u32::MAX { None } else { Some(raw_bfid) };
    let header_fields_bytes = r.read_blob()?;
    let schema_deflated = r.read_blob()?;

    let tcount = r.read_u32()? as usize;
    let mut type_names = Vec::with_capacity(tcount);
    for _ in 0..tcount {
        type_names.push(String::from_utf8_lossy(&r.read_blob()?).into_owned());
    }

    let bcount = r.read_u32()? as usize;
    let mut blobs = Vec::with_capacity(bcount);
    for _ in 0..bcount {
        blobs.push((r.read_u32()?, r.read_u32()?));
    }

    let ncount = r.read_u32()? as usize;
    let mut nodes = Vec::with_capacity(ncount);
    for _ in 0..ncount {
        let session_id = r.read_u32()?;
        let local_id = r.read_u32()?;
        let parent_idx = r.read_u32()?;
        let type_id = r.read_u16()?;
        let flags = r.read_u8()?;
        let x = r.read_f32()?;
        let y = r.read_f32()?;
        let w = r.read_f32()?;
        let h = r.read_f32()?;
        let name_off = r.read_u32()?;
        let name_len = r.read_u32()?;
        let txt_off = r.read_u32()?;
        let txt_len = r.read_u32()?;
        let slice_start = r.read_u32()?;
        let slice_len = r.read_u32()?;
        let child_start = r.read_u32()?;
        let child_count = r.read_u32()?;
        let ref_guid_start = r.read_u32()?;
        let ref_guid_count = r.read_u32()?;
        let ref_key_start = r.read_u32()?;
        let ref_key_count = r.read_u32()?;
        let ref_blob_start = r.read_u32()?;
        let ref_blob_count = r.read_u32()?;
        let desc_count = r.read_u32()?;
        nodes.push(NodeRec {
            session_id,
            local_id,
            parent_idx,
            type_id,
            vis: (flags & 1) != 0,
            internal_only: (flags & 2) != 0,
            removed: (flags & 4) != 0,
            is_global_style_var: (flags & 8) != 0,
            is_screen: (flags & 16) != 0,
            x,
            y,
            w,
            h,
            name_off,
            name_len,
            txt_off,
            txt_len,
            slice_start,
            slice_len,
            child_start,
            child_count,
            ref_guid_start,
            ref_guid_count,
            ref_key_start,
            ref_key_count,
            ref_blob_start,
            ref_blob_count,
            desc_count,
        });
    }

    let ccount = r.read_u32()? as usize;
    let mut children_flat = Vec::with_capacity(ccount);
    for _ in 0..ccount {
        children_flat.push(r.read_u32()?);
    }

    let rgcount = r.read_u32()? as usize;
    let mut ref_guids_flat = Vec::with_capacity(rgcount);
    for _ in 0..rgcount {
        ref_guids_flat.push((r.read_u32()?, r.read_u32()?));
    }

    let rkcount = r.read_u32()? as usize;
    let mut ref_keys_flat = Vec::with_capacity(rkcount);
    for _ in 0..rkcount {
        ref_keys_flat.push((r.read_u32()?, r.read_u32()?));
    }

    let rbcount = r.read_u32()? as usize;
    let mut ref_blobs_flat = Vec::with_capacity(rbcount);
    for _ in 0..rbcount {
        ref_blobs_flat.push(r.read_u32()?);
    }

    let kcount = r.read_u32()? as usize;
    let mut key_entries = Vec::with_capacity(kcount);
    for _ in 0..kcount {
        key_entries.push((r.read_u32()?, r.read_u32()?, r.read_u32()?));
    }

    let strings_pool = r.read_blob()?;

    build_loaded_doc(
        doc_key,
        meta,
        summary,
        images_manifest,
        fig_kiwi_version,
        is_board,
        node_changes_field_id,
        blobs_field_id,
        header_fields_bytes,
        schema_deflated,
        type_names,
        blobs,
        nodes,
        children_flat,
        ref_guids_flat,
        ref_keys_flat,
        ref_blobs_flat,
        key_entries,
        strings_pool,
        canvas_raw_path,
    )
}

fn build_loaded_doc(
    doc_key: String,
    meta: DocMeta,
    summary: SummaryDoc,
    images_manifest: HashMap<String, ImageManifestEntry>,
    fig_kiwi_version: u32,
    is_board: bool,
    node_changes_field_id: u32,
    blobs_field_id: Option<u32>,
    header_fields_bytes: Vec<u8>,
    schema_deflated: Vec<u8>,
    type_names: Vec<String>,
    blobs: Vec<(u32, u32)>,
    nodes: Vec<NodeRec>,
    children_flat: Vec<u32>,
    ref_guids_flat: Vec<(u32, u32)>,
    ref_keys_flat: Vec<(u32, u32)>,
    ref_blobs_flat: Vec<u32>,
    key_entries: Vec<(u32, u32, u32)>,
    strings_pool: Vec<u8>,
    canvas_raw_path: &Path,
) -> Result<LoadedDocument> {
    let mut guid_to_idx = HashMap::with_capacity(nodes.len());
    let mut global_style_vars = Vec::new();
    for (idx, n) in nodes.iter().enumerate() {
        let g = n.guid_key();
        if !n.removed || !guid_to_idx.contains_key(&g) {
            guid_to_idx.insert(g, idx as u32);
        }
        if !n.removed && n.is_global_style_var {
            global_style_vars.push(idx as u32);
        }
    }

    let mut key_to_idx = HashMap::with_capacity(key_entries.len());
    for &(ko, kl, idx) in &key_entries {
        let k = pool_str(&strings_pool, ko, kl);
        if !k.is_empty() {
            key_to_idx.insert(k.to_string(), idx);
        }
    }

    let mut screen_meta_by_id = HashMap::new();
    for page in &summary.pages {
        for sc in &page.screens {
            screen_meta_by_id.insert(sc.id.clone(), sc.clone());
        }
    }

    let canvas_file = File::open(canvas_raw_path)?;
    let canvas_mmap = unsafe { Mmap::map(&canvas_file)? };

    Ok(LoadedDocument {
        doc_key,
        meta,
        summary,
        images_manifest,
        fig_kiwi_version,
        is_board,
        node_changes_field_id,
        blobs_field_id,
        header_fields_bytes,
        schema_deflated,
        type_names,
        blobs,
        nodes,
        children_flat,
        ref_guids_flat,
        ref_keys_flat,
        ref_blobs_flat,
        strings_pool,
        guid_to_idx,
        key_to_idx,
        global_style_vars,
        screen_meta_by_id,
        canvas_mmap,
    })
}

impl LoadedDocument {
    #[inline]
    pub fn node_idx(&self, node_id: &str) -> Option<u32> {
        let (s, l) = parse_guid_str(node_id)?;
        self.guid_to_idx.get(&guid_u64(s, l)).copied()
    }

    #[inline]
    pub fn node_name(&self, idx: u32) -> &str {
        let n = &self.nodes[idx as usize];
        pool_str(&self.strings_pool, n.name_off, n.name_len)
    }

    #[inline]
    pub fn node_txt(&self, idx: u32) -> &str {
        let n = &self.nodes[idx as usize];
        pool_str(&self.strings_pool, n.txt_off, n.txt_len)
    }

    #[inline]
    pub fn node_type(&self, idx: u32) -> &str {
        let tid = self.nodes[idx as usize].type_id as usize;
        self.type_names.get(tid).map(|s| s.as_str()).unwrap_or("UNKNOWN")
    }

    pub fn find_page_idx(&self, idx: u32) -> Option<u32> {
        let mut cur = idx;
        let mut seen = HashSet::new();
        while cur != u32::MAX && seen.insert(cur) {
            if self.node_type(cur) == "CANVAS" {
                return Some(cur);
            }
            cur = self.nodes[cur as usize].parent_idx;
        }
        None
    }

    pub fn find_enclosing_screen_idx(&self, idx: u32) -> u32 {
        let mut cur = idx;
        let mut seen = HashSet::new();
        let mut top_candidate = None;
        while cur != u32::MAX && seen.insert(cur) {
            if self.nodes[cur as usize].is_screen {
                return cur;
            }
            let t = self.node_type(cur);
            if t != "CANVAS" && t != "DOCUMENT" {
                top_candidate = Some(cur);
            }
            cur = self.nodes[cur as usize].parent_idx;
        }
        top_candidate.unwrap_or(idx)
    }

    pub fn breadcrumbs(&self, idx: u32) -> Vec<serde_json::Value> {
        let mut chain = Vec::new();
        let mut cur = idx;
        let mut seen = HashSet::new();
        while cur != u32::MAX && seen.insert(cur) {
            if self.node_type(cur) == "DOCUMENT" {
                break;
            }
            chain.push(serde_json::json!({
                "id": self.nodes[cur as usize].id_string(),
                "name": self.node_name(cur),
                "type": self.node_type(cur),
            }));
            cur = self.nodes[cur as usize].parent_idx;
        }
        chain.reverse();
        chain
    }

    pub fn node_brief(&self, idx: u32) -> serde_json::Value {
        let n = &self.nodes[idx as usize];
        let mut obj = serde_json::json!({
            "id": n.id_string(),
            "name": self.node_name(idx),
            "type": self.node_type(idx),
            "width": round2(n.w),
            "height": round2(n.h),
            "x": round2(n.x),
            "y": round2(n.y),
            "breadcrumbs": self.breadcrumbs(idx),
        });
        let txt = self.node_txt(idx);
        if !txt.is_empty() {
            obj["text"] = serde_json::Value::String(txt.to_string());
        }
        obj
    }

    pub fn get_page_tree(
        &self,
        root_id: Option<&str>,
        page_id: Option<&str>,
        depth: usize,
        max_children: usize,
    ) -> Option<serde_json::Value> {
        let target_str = root_id
            .filter(|s| !s.is_empty())
            .or_else(|| page_id.filter(|s| !s.is_empty()))
            .or_else(|| self.summary.pages.first().map(|p| p.id.as_str()))?;
        let start_idx = self.node_idx(target_str)?;
        let max_depth = depth.min(8);

        fn build(doc: &LoadedDocument, idx: u32, level: usize, max_depth: usize, max_children: usize) -> serde_json::Value {
            let n = &doc.nodes[idx as usize];
            let cc = n.child_count as usize;
            let cs = n.child_start as usize;
            let mut obj = serde_json::json!({
                "id": n.id_string(),
                "name": doc.node_name(idx),
                "type": doc.node_type(idx),
                "visible": n.vis,
                "width": round2(n.w),
                "height": round2(n.h),
                "x": round2(n.x),
                "y": round2(n.y),
                "childCount": cc,
                "isScreen": n.is_screen,
            });
            let txt = doc.node_txt(idx);
            if !txt.is_empty() {
                obj["text"] = serde_json::Value::String(txt.to_string());
            }
            if level < max_depth && cc > 0 {
                let kids: Vec<serde_json::Value> = doc.children_flat[cs..cs + cc]
                    .iter()
                    .take(max_children)
                    .map(|&cid| build(doc, cid, level + 1, max_depth, max_children))
                    .collect();
                obj["children"] = serde_json::Value::Array(kids);
                if cc > max_children {
                    obj["truncatedChildren"] = serde_json::Value::from(cc - max_children);
                }
            }
            obj
        }

        Some(build(self, start_idx, 0, max_depth, max_children))
    }

    pub fn find_nodes(
        &self,
        query: &str,
        node_type: Option<&str>,
        page_id: Option<&str>,
        root_id: Option<&str>,
        include_hidden: bool,
        limit: usize,
    ) -> Vec<serde_json::Value> {
        let q = query.trim().to_ascii_lowercase();
        let type_filter = node_type
            .map(|t| t.trim().to_ascii_uppercase())
            .filter(|t| !t.is_empty());
        let max_results = limit.clamp(1, 200);
        let mut results = Vec::new();

        let visit = |idx: u32, out: &mut Vec<serde_json::Value>| {
            if out.len() >= max_results {
                return;
            }
            let n = &self.nodes[idx as usize];
            if n.removed || (!include_hidden && !n.vis) {
                return;
            }
            let t = self.node_type(idx);
            if t == "DOCUMENT" || t == "CANVAS" {
                return;
            }
            if let Some(ref tf) = type_filter {
                if t != tf.as_str() {
                    return;
                }
            }
            let id_str = n.id_string();
            let name = self.node_name(idx);
            let txt = self.node_txt(idx);
            if !q.is_empty() {
                let id_match = id_str.to_ascii_lowercase() == q;
                let name_match = name.to_ascii_lowercase().contains(&q);
                let txt_match = !txt.is_empty() && txt.to_ascii_lowercase().contains(&q);
                if !id_match && !name_match && !txt_match {
                    return;
                }
            }

            let screen_idx = self.find_enclosing_screen_idx(idx);
            let screen_id = self.nodes[screen_idx as usize].id_string();
            let smeta = self.screen_meta_by_id.get(&screen_id);
            let page_idx = self.find_page_idx(screen_idx);
            let page_id_res = smeta
                .map(|m| m.page_id.clone())
                .or_else(|| page_idx.map(|pi| self.nodes[pi as usize].id_string()));
            let page_name_res = smeta
                .map(|m| m.page_name.clone())
                .or_else(|| page_idx.map(|pi| self.node_name(pi).to_string()));

            let mut item = serde_json::json!({
                "id": id_str,
                "name": name,
                "type": t,
                "width": round2(n.w),
                "height": round2(n.h),
                "screenId": screen_id,
                "screenName": smeta.map(|m| m.name.as_str()).unwrap_or_else(|| self.node_name(screen_idx)),
                "pageId": page_id_res,
                "pageName": page_name_res,
            });
            if !txt.is_empty() {
                item["text"] = serde_json::Value::String(txt.to_string());
            }
            out.push(item);
        };

        if let Some(rid) = root_id.filter(|s| !s.is_empty()) {
            if let Some(ridx) = self.node_idx(rid) {
                let mut stack = vec![ridx];
                while let Some(id) = stack.pop() {
                    if results.len() >= max_results {
                        break;
                    }
                    visit(id, &mut results);
                    let n = &self.nodes[id as usize];
                    let cs = n.child_start as usize;
                    let cc = n.child_count as usize;
                    for &cid in self.children_flat[cs..cs + cc].iter().rev() {
                        stack.push(cid);
                    }
                }
            }
            return results;
        }

        let pages_to_scan: Vec<String> = if let Some(pid) = page_id.filter(|s| !s.is_empty()) {
            vec![pid.to_string()]
        } else {
            self.summary
                .pages
                .iter()
                .filter(|p| !p.internal_only)
                .map(|p| p.id.clone())
                .collect()
        };

        for pid in pages_to_scan {
            if results.len() >= max_results {
                break;
            }
            if let Some(pidx) = self.node_idx(&pid) {
                let mut stack = vec![pidx];
                while let Some(id) = stack.pop() {
                    if results.len() >= max_results {
                        break;
                    }
                    visit(id, &mut results);
                    let n = &self.nodes[id as usize];
                    let cs = n.child_start as usize;
                    let cc = n.child_count as usize;
                    for &cid in self.children_flat[cs..cs + cc].iter().rev() {
                        stack.push(cid);
                    }
                }
            }
        }

        results
    }

    pub fn extract_subset_fig(&self, target_node_id: &str, max_closure_nodes: usize) -> Result<(Vec<u8>, usize)> {
        let target_idx = self
            .node_idx(target_node_id)
            .ok_or_else(|| anyhow::anyhow!("Node \"{}\" not found in archive.", target_node_id))?;

        let total = self.nodes.len();
        let mut needed = vec![false; total];
        let mut needed_order = Vec::with_capacity(2048);

        let mark_needed = |idx: u32, needed: &mut Vec<bool>, order: &mut Vec<u32>| {
            let iu = idx as usize;
            if iu < needed.len() && !needed[iu] {
                needed[iu] = true;
                order.push(idx);
            }
        };

        let add_ancestors = |start_idx: u32, needed: &mut Vec<bool>, order: &mut Vec<u32>| {
            let mut cur = self.nodes[start_idx as usize].parent_idx;
            while cur != u32::MAX && (cur as usize) < needed.len() && !needed[cur as usize] {
                needed[cur as usize] = true;
                order.push(cur);
                cur = self.nodes[cur as usize].parent_idx;
            }
        };

        if let Some(root_idx) = self.guid_to_idx.get(&guid_u64(0, 0)).copied() {
            mark_needed(root_idx, &mut needed, &mut needed_order);
        }

        for &gidx in &self.global_style_vars {
            mark_needed(gidx, &mut needed, &mut needed_order);
            add_ancestors(gidx, &mut needed, &mut needed_order);
        }

        mark_needed(target_idx, &mut needed, &mut needed_order);
        add_ancestors(target_idx, &mut needed, &mut needed_order);

        let mut expanded = vec![false; total];
        let mut queue = vec![target_idx];

        while let Some(id) = queue.pop() {
            let iu = id as usize;
            if expanded[iu] {
                continue;
            }
            expanded[iu] = true;

            if needed_order.len() > max_closure_nodes {
                bail!(
                    "Selection \"{}\" exceeds safe isolated closure limit ({} nodes). Select a smaller screen or element.",
                    target_node_id,
                    max_closure_nodes
                );
            }

            let n = &self.nodes[iu];
            let cs = n.child_start as usize;
            let cc = n.child_count as usize;
            for &cid in &self.children_flat[cs..cs + cc] {
                mark_needed(cid, &mut needed, &mut needed_order);
                if !expanded[cid as usize] {
                    queue.push(cid);
                }
            }

            let rgs = n.ref_guid_start as usize;
            let rgc = n.ref_guid_count as usize;
            for &(gs, gl) in &self.ref_guids_flat[rgs..rgs + rgc] {
                if let Some(&ridx) = self.guid_to_idx.get(&guid_u64(gs, gl)) {
                    mark_needed(ridx, &mut needed, &mut needed_order);
                    add_ancestors(ridx, &mut needed, &mut needed_order);
                    if !expanded[ridx as usize] {
                        queue.push(ridx);
                    }
                }
            }

            let rks = n.ref_key_start as usize;
            let rkc = n.ref_key_count as usize;
            for &(ko, kl) in &self.ref_keys_flat[rks..rks + rkc] {
                let kstr = pool_str(&self.strings_pool, ko, kl);
                if let Some(&ridx) = self.key_to_idx.get(kstr) {
                    mark_needed(ridx, &mut needed, &mut needed_order);
                    add_ancestors(ridx, &mut needed, &mut needed_order);
                    if !expanded[ridx as usize] {
                        queue.push(ridx);
                    }
                }
            }
        }

        // Preserve canonical document record ordering for deterministic Kiwi output
        needed_order.sort_unstable();

        let canvas_bytes: &[u8] = &self.canvas_mmap;
        let mut node_slices: Vec<&[u8]> = Vec::with_capacity(needed_order.len());
        let mut needed_blobs = vec![false; self.blobs.len()];
        let mut max_blob_idx: Option<usize> = None;

        for &nidx in &needed_order {
            let n = &self.nodes[nidx as usize];
            let s = n.slice_start as usize;
            let e = s + n.slice_len as usize;
            if e <= canvas_bytes.len() {
                node_slices.push(&canvas_bytes[s..e]);
            }
            let bs = n.ref_blob_start as usize;
            let bc = n.ref_blob_count as usize;
            for &bidx_u32 in &self.ref_blobs_flat[bs..bs + bc] {
                let bidx = bidx_u32 as usize;
                if bidx < needed_blobs.len() {
                    needed_blobs[bidx] = true;
                    max_blob_idx = Some(max_blob_idx.map(|m| m.max(bidx)).unwrap_or(bidx));
                }
            }
        }

        let mut sparse_blobs: Vec<Option<&[u8]>> = Vec::new();
        if let Some(max_b) = max_blob_idx {
            sparse_blobs.reserve(max_b + 1);
            for bidx in 0..=max_b {
                if needed_blobs[bidx] {
                    let (bo, bl) = self.blobs[bidx];
                    let bs = bo as usize;
                    let be = bs + bl as usize;
                    if be <= canvas_bytes.len() {
                        sparse_blobs.push(Some(&canvas_bytes[bs..be]));
                    } else {
                        sparse_blobs.push(None);
                    }
                } else {
                    sparse_blobs.push(None);
                }
            }
        }

        let mini_fig = build_subset_fig_kiwi(
            self.is_board,
            self.fig_kiwi_version,
            &self.schema_deflated,
            &self.header_fields_bytes,
            self.node_changes_field_id,
            self.blobs_field_id,
            &node_slices,
            &sparse_blobs,
        )?;

        Ok((mini_fig, needed_order.len()))
    }
}
