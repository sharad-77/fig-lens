use anyhow::{bail, Context, Result};
use flate2::read::DeflateDecoder;
use memmap2::Mmap;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

use crate::kiwi::write_var_uint;

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImageManifestEntry {
    pub mime: String,
    pub ext: String,
    #[serde(rename = "byteLength")]
    pub byte_length: usize,
}

pub struct ExtractedArchive {
    pub is_board: bool,
    pub version: u32,
    pub schema_deflated: Vec<u8>,
    pub schema_raw: Vec<u8>,
    pub canvas_raw: Vec<u8>,
    pub images_manifest: HashMap<String, ImageManifestEntry>,
}

pub fn sanitize_hash(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect()
}

pub fn detect_image_format(bytes: &[u8]) -> (&'static str, &'static str) {
    if bytes.len() >= 8 && bytes[0..4] == [0x89, 0x50, 0x4e, 0x47] {
        return ("image/png", "png");
    }
    if bytes.len() >= 3 && bytes[0..3] == [0xff, 0xd8, 0xff] {
        return ("image/jpeg", "jpg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ("image/webp", "webp");
    }
    let head_len = bytes.len().min(96);
    if let Ok(head) = std::str::from_utf8(&bytes[..head_len]) {
        let trimmed = head.trim_start();
        if trimmed.starts_with("<svg") || trimmed.starts_with("<?xml") {
            return ("image/svg+xml", "svg");
        }
    }
    ("application/octet-stream", "bin")
}

pub fn compute_doc_key(resolved_path: &Path, size: u64, mtime_ms_trunc: u64, schema_version: u32) -> String {
    let stem = resolved_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document")
        .to_lowercase();
    let mut base = String::new();
    let mut prev_dash = false;
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            base.push('-');
            prev_dash = true;
        }
    }
    let base = base.trim_matches('-');
    let base_clipped = if base.is_empty() {
        "document"
    } else if base.len() > 32 {
        &base[..32]
    } else {
        base
    };

    let mut hasher = Sha1::new();
    let input = format!(
        "{}|{}|{}|v{}",
        resolved_path.display(),
        size,
        mtime_ms_trunc,
        schema_version
    );
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(6).map(|b| format!("{:02x}", b)).collect();
    format!("{}-{}", base_clipped, hex)
}

fn fig_kind(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 16 {
        return None;
    }
    if &bytes[..8] == b"fig-kiwi" {
        Some(false)
    } else if &bytes[..8] == b"fig-jam." {
        Some(true)
    } else {
        None
    }
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && bytes[0..4] == [0x89, 0x50, 0x4e, 0x47]
}

fn parse_fig_kiwi_container(data: &[u8]) -> Result<(bool, u32, Vec<&[u8]>)> {
    let is_board = fig_kind(data).ok_or_else(|| anyhow::anyhow!("Not a fig-kiwi container"))?;
    let version = u32::from_le_bytes([data[8], data[9], data[10], data[11]]);
    let mut offset = 12usize;
    let mut chunks = Vec::new();
    while offset + 4 <= data.len() {
        let len = u32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ]) as usize;
        offset += 4;
        if offset + len > data.len() {
            bail!(
                "Corrupted .fig chunk at offset {} (declared {} bytes, {} remain)",
                offset - 4,
                len,
                data.len() - offset
            );
        }
        chunks.push(&data[offset..offset + len]);
        offset += len;
    }
    if chunks.len() < 2 {
        bail!("Invalid .fig container: fewer than 2 chunks");
    }
    Ok((is_board, version, chunks))
}

fn inflate_raw(compressed: &[u8]) -> Result<Vec<u8>> {
    let mut dec = DeflateDecoder::new(compressed);
    let mut out = Vec::with_capacity(compressed.len() * 3);
    dec.read_to_end(&mut out)
        .context("Failed to raw-inflate chunk")?;
    Ok(out)
}

fn decompress_kiwi_data(compressed: &[u8]) -> Result<Vec<u8>> {
    if compressed.len() >= 4 && compressed[0..4] == ZSTD_MAGIC {
        zstd::stream::decode_all(Cursor::new(compressed))
            .context("Failed to zstd-decompress canvas payload")
    } else {
        inflate_raw(compressed)
    }
}

fn is_likely_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".json")
}

pub fn extract_fig_archive(
    fig_path: &Path,
    images_dir: &Path,
    thumbnail_path: &Path,
) -> Result<ExtractedArchive> {
    let file = File::open(fig_path).with_context(|| format!("Failed to open {}", fig_path.display()))?;
    let mmap = unsafe { Mmap::map(&file)? };
    let bytes: &[u8] = &mmap;

    if fig_kind(bytes).is_some() {
        let (is_board, version, chunks) = parse_fig_kiwi_container(bytes)?;
        let schema_deflated = chunks[0].to_vec();
        let schema_raw = inflate_raw(&schema_deflated)?;
        let canvas_raw = decompress_kiwi_data(chunks[1])?;
        let thumbnail_png = chunks
            .iter()
            .skip(2)
            .find(|c| is_png(c))
            .map(|c| c.to_vec());
        if let Some(ref thumb) = thumbnail_png {
            let _ = fs::write(thumbnail_path, thumb);
        }
        return Ok(ExtractedArchive {
            is_board,
            version,
            schema_deflated,
            schema_raw,
            canvas_raw,
            images_manifest: HashMap::new(),
        });
    }

    let cursor = Cursor::new(bytes);
    let mut zip = ZipArchive::new(cursor).context("Not a .fig ZIP archive or raw fig-kiwi container")?;

    let mut canvas_idx: Option<usize> = None;
    let mut canvas_fallback_idx: Option<(usize, u64)> = None;
    let mut thumbnail_idx: Option<usize> = None;
    let mut image_entries: Vec<(usize, String)> = Vec::new();

    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i)?;
        let name = entry.name().to_string();
        if name == "canvas.fig" || name == "canvas" {
            if canvas_idx.is_none() || name == "canvas.fig" {
                canvas_idx = Some(i);
            }
        } else if name == "thumbnail.png" {
            thumbnail_idx = Some(i);
        } else if name.starts_with("images/") && name.len() > "images/".len() && !name.ends_with('/') {
            let raw_hash = &name["images/".len()..];
            let safe = sanitize_hash(raw_hash);
            if !safe.is_empty() {
                image_entries.push((i, safe));
            }
        } else if !entry.is_dir() && !is_likely_asset(&name) {
            let sz = entry.size();
            if canvas_fallback_idx.map(|(_, prev)| sz > prev).unwrap_or(true) {
                canvas_fallback_idx = Some((i, sz));
            }
        }
    }

    let target_canvas_idx = canvas_idx
        .or_else(|| canvas_fallback_idx.map(|(i, _)| i))
        .ok_or_else(|| anyhow::anyhow!("No canvas.fig found in ZIP archive"))?;

    // Extract canvas.fig first
    let canvas_bytes = {
        let mut entry = zip.by_index(target_canvas_idx)?;
        let mut buf = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut buf)?;
        buf
    };

    if let Some(tidx) = thumbnail_idx {
        let mut entry = zip.by_index(tidx)?;
        let mut buf = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut buf)?;
        if !buf.is_empty() {
            let _ = fs::write(thumbnail_path, &buf);
        }
    }

    // Read image payloads (ZIP reader itself is sequential/seekable; clone mmap views via parallel ZipArchive!)
    fs::create_dir_all(images_dir)?;
    let image_manifest_list: Vec<(String, ImageManifestEntry)> = image_entries
        .into_par_iter()
        .map_init(
            || ZipArchive::new(Cursor::new(bytes)).ok(),
            |archive_opt, (zip_idx, safe_hash)| -> Result<Option<(String, ImageManifestEntry)>> {
                let Some(archive) = archive_opt.as_mut() else {
                    return Ok(None);
                };
                let mut entry = archive.by_index(zip_idx)?;
                let mut buf = Vec::with_capacity(entry.size() as usize);
                entry.read_to_end(&mut buf)?;
                if buf.is_empty() {
                    return Ok(None);
                }
                let (mime, ext) = detect_image_format(&buf);
                let out_path: PathBuf = images_dir.join(&safe_hash);
                if !out_path.exists() {
                    fs::write(&out_path, &buf)?;
                }
                Ok(Some((
                    safe_hash,
                    ImageManifestEntry {
                        mime: mime.to_string(),
                        ext: ext.to_string(),
                        byte_length: buf.len(),
                    },
                )))
            },
        )
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .flatten()
        .collect();

    let mut images_manifest = HashMap::with_capacity(image_manifest_list.len());
    for (k, v) in image_manifest_list {
        images_manifest.insert(k, v);
    }

    let (is_board, version, chunks) = parse_fig_kiwi_container(&canvas_bytes)?;
    let schema_deflated = chunks[0].to_vec();
    let schema_raw = inflate_raw(&schema_deflated)?;
    let canvas_raw = decompress_kiwi_data(chunks[1])?;

    Ok(ExtractedArchive {
        is_board,
        version,
        schema_deflated,
        schema_raw,
        canvas_raw,
        images_manifest,
    })
}

pub fn build_subset_fig_kiwi(
    is_board: bool,
    version: u32,
    schema_deflated: &[u8],
    header_fields_bytes: &[u8],
    node_changes_field_id: u32,
    blobs_field_id: Option<u32>,
    node_slices: &[&[u8]],
    blob_slices: &[Option<&[u8]>],
) -> Result<Vec<u8>> {
    let approx_msg_size: usize = header_fields_bytes.len()
        + node_slices.iter().map(|s| s.len()).sum::<usize>()
        + blob_slices
            .iter()
            .map(|b| b.map(|x| x.len()).unwrap_or(1))
            .sum::<usize>()
        + 64;
    let mut msg = Vec::with_capacity(approx_msg_size);

    msg.extend_from_slice(header_fields_bytes);

    // nodeChanges array
    write_var_uint(&mut msg, node_changes_field_id);
    write_var_uint(&mut msg, node_slices.len() as u32);
    for slice in node_slices {
        msg.extend_from_slice(slice);
    }

    // Sparse blobs array preserving exact blob indices
    if let (Some(bfid), false) = (blobs_field_id, blob_slices.is_empty()) {
        write_var_uint(&mut msg, bfid);
        write_var_uint(&mut msg, blob_slices.len() as u32);
        for b_opt in blob_slices {
            match b_opt {
                Some(raw_blob) => msg.extend_from_slice(raw_blob),
                None => msg.push(0x00), // Blob { bytes: [] } -> byte[] length 0
            }
        }
    }

    // Message end marker
    msg.push(0x00);

    let compressed = zstd::encode_all(Cursor::new(&msg), 1)
        .context("Failed to zstd-compress subset Kiwi message")?;

    let mut out = Vec::with_capacity(16 + schema_deflated.len() + 4 + compressed.len());
    out.extend_from_slice(if is_board { b"fig-jam." } else { b"fig-kiwi" });
    out.extend_from_slice(&version.to_le_bytes());
    out.extend_from_slice(&(schema_deflated.len() as u32).to_le_bytes());
    out.extend_from_slice(schema_deflated);
    out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
    out.extend_from_slice(&compressed);
    Ok(out)
}
