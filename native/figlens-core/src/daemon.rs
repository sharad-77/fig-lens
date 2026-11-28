use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::time::Instant;

use crate::index::{open_or_index_document, LoadedDocument};

#[derive(Deserialize)]
struct RpcRequest {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct RpcResponse {
    id: Value,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct DaemonState {
    doc: Option<LoadedDocument>,
}

fn read_linux_rss_mb() -> u64 {
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kb: u64 = rest
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0);
                return (kb + 512) / 1024;
            }
        }
    }
    0
}

fn handle_request(state: &mut DaemonState, method: &str, params: &Value) -> Result<Value> {
    match method {
        "ping" => Ok(json!({
            "pong": true,
            "engine": "figlens-core-rust",
            "version": env!("CARGO_PKG_VERSION"),
            "rssMB": read_linux_rss_mb(),
        })),

        "get_memory" => Ok(json!({
            "rssMB": read_linux_rss_mb(),
            "nodesIndexed": state.doc.as_ref().map(|d| d.nodes.len()).unwrap_or(0),
        })),

        "open" => {
            let file_path = params["filePath"]
                .as_str()
                .ok_or_else(|| anyhow!("Missing filePath"))?;
            let cache_root = params["cacheRoot"]
                .as_str()
                .ok_or_else(|| anyhow!("Missing cacheRoot"))?;
            let explicit_doc_key = params["docKey"].as_str();

            let p = PathBuf::from(file_path);
            let md = std::fs::metadata(&p)?;
            let file_size = params["fileSize"].as_u64().unwrap_or_else(|| md.len());
            let mtime_ms = params["mtimeMs"].as_f64().unwrap_or(0.0);

            let t0 = Instant::now();
            let (doc, from_cache) = open_or_index_document(
                &p,
                &PathBuf::from(cache_root),
                explicit_doc_key,
                file_size,
                mtime_ms,
            )?;
            let elapsed_ms = t0.elapsed().as_millis() as u64;

            let resp = json!({
                "docKey": doc.doc_key,
                "fromCache": from_cache,
                "elapsedMs": elapsed_ms,
                "rssMB": read_linux_rss_mb(),
                "meta": doc.meta,
                "summary": doc.summary,
                "imagesManifest": doc.images_manifest,
            });
            state.doc = Some(doc);
            Ok(resp)
        }

        "list_pages" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let include_internal = params["includeInternal"].as_bool().unwrap_or(false);
            let pages: Vec<Value> = doc
                .summary
                .pages
                .iter()
                .filter(|p| include_internal || !p.internal_only)
                .map(|p| {
                    json!({
                        "id": p.id,
                        "name": p.name,
                        "internalOnly": p.internal_only,
                        "nodeCount": p.node_count,
                        "screenCount": p.screen_count,
                        "bounds": p.bounds,
                        "sections": p.sections,
                    })
                })
                .collect();
            Ok(json!(pages))
        }

        "list_screens" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let page_id = params["pageId"].as_str().filter(|s| !s.is_empty());
            let query = params["query"].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let offset = params["offset"].as_u64().unwrap_or(0) as usize;
            let limit = params["limit"].as_u64().unwrap_or(200).clamp(1, 2000) as usize;

            let mut collected = Vec::new();
            for p in &doc.summary.pages {
                if let Some(pid) = page_id {
                    if p.id != pid {
                        continue;
                    }
                } else if p.internal_only {
                    continue;
                }
                for sc in &p.screens {
                    if !query.is_empty() {
                        let hay = format!(
                            "{} {} {}",
                            sc.name,
                            sc.section_name.as_deref().unwrap_or(""),
                            sc.id
                        )
                        .to_ascii_lowercase();
                        if !hay.contains(&query) {
                            continue;
                        }
                    }
                    collected.push(sc);
                }
            }
            let total = collected.len();
            let slice: Vec<_> = collected.into_iter().skip(offset).take(limit).collect();
            Ok(json!({ "total": total, "screens": slice }))
        }

        "get_page_tree" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let root_id = params["rootId"].as_str();
            let page_id = params["pageId"].as_str();
            let depth = params["depth"].as_u64().unwrap_or(2) as usize;
            let max_children = params["maxChildren"].as_u64().unwrap_or(120) as usize;
            Ok(doc
                .get_page_tree(root_id, page_id, depth, max_children)
                .unwrap_or(Value::Null))
        }

        "find_nodes" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let query = params["query"].as_str().unwrap_or("");
            let node_type = params["type"].as_str();
            let page_id = params["pageId"].as_str();
            let root_id = params["rootId"].as_str();
            let include_hidden = params["includeHidden"].as_bool().unwrap_or(false);
            let limit = params["limit"].as_u64().unwrap_or(50) as usize;
            let matches = doc.find_nodes(query, node_type, page_id, root_id, include_hidden, limit);
            Ok(json!(matches))
        }

        "resolve_nodes" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let raw_ids = params["nodeIds"]
                .as_array()
                .ok_or_else(|| anyhow!("Missing nodeIds array"))?;

            let mut valid_indices = Vec::new();
            for item in raw_ids {
                if let Some(s) = item.as_str() {
                    if let Some(idx) = doc.node_idx(s) {
                        valid_indices.push(idx);
                    }
                }
            }

            let explicit_screen_idx = params["screenId"]
                .as_str()
                .and_then(|s| doc.node_idx(s));
            let explicit_page_idx = params["pageId"]
                .as_str()
                .and_then(|s| doc.node_idx(s));

            let primary_idx = valid_indices.first().copied().or(explicit_screen_idx);
            let resolved_screen_idx = explicit_screen_idx
                .or_else(|| primary_idx.map(|i| doc.find_enclosing_screen_idx(i)));
            let resolved_page_idx = resolved_screen_idx
                .and_then(|si| doc.find_page_idx(si))
                .or(explicit_page_idx);

            let resolved_screen_id = resolved_screen_idx.map(|i| doc.nodes[i as usize].id_string());
            let resolved_page_id = resolved_page_idx.map(|i| doc.nodes[i as usize].id_string());

            let selected_nodes: Vec<Value> = if !valid_indices.is_empty() {
                valid_indices.iter().map(|&i| doc.node_brief(i)).collect()
            } else if let Some(si) = resolved_screen_idx {
                vec![doc.node_brief(si)]
            } else {
                Vec::new()
            };

            let selected_node_ids: Vec<String> = if !valid_indices.is_empty() {
                valid_indices
                    .iter()
                    .map(|&i| doc.nodes[i as usize].id_string())
                    .collect()
            } else if let Some(ref sid) = resolved_screen_id {
                vec![sid.clone()]
            } else {
                Vec::new()
            };

            Ok(json!({
                "pageId": resolved_page_id,
                "screenId": resolved_screen_id,
                "selectedNodeIds": selected_node_ids,
                "selectedNodes": selected_nodes,
            }))
        }

        "get_breadcrumbs" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let node_id = params["nodeId"]
                .as_str()
                .ok_or_else(|| anyhow!("Missing nodeId"))?;
            let idx = doc
                .node_idx(node_id)
                .ok_or_else(|| anyhow!("Unknown nodeId {}", node_id))?;
            let screen_idx = doc.find_enclosing_screen_idx(idx);
            let page_idx = doc.find_page_idx(screen_idx);
            Ok(json!({
                "nodeId": node_id,
                "screenId": doc.nodes[screen_idx as usize].id_string(),
                "pageId": page_idx.map(|pi| doc.nodes[pi as usize].id_string()),
                "breadcrumbs": doc.breadcrumbs(idx),
            }))
        }

        "extract_subset" => {
            let doc = state.doc.as_ref().ok_or_else(|| anyhow!("No document loaded"))?;
            let target_id = params["targetNodeId"]
                .as_str()
                .ok_or_else(|| anyhow!("Missing targetNodeId"))?;
            let max_nodes = params["maxClosureNodes"].as_u64().unwrap_or(65000) as usize;
            let t0 = Instant::now();
            let (mini_fig, subset_count) = doc.extract_subset_fig(target_id, max_nodes)?;
            let elapsed_ms = t0.elapsed().as_millis() as u64;
            let fig_kiwi_base64 = BASE64.encode(&mini_fig);
            Ok(json!({
                "targetNodeId": target_id,
                "subsetCount": subset_count,
                "byteLength": mini_fig.len(),
                "elapsedMs": elapsed_ms,
                "figKiwiBase64": fig_kiwi_base64,
            }))
        }

        _ => Err(anyhow!("Unknown figlens-core method: {}", method)),
    }
}

pub fn run_daemon() -> Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let mut state = DaemonState { doc: None };

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(err) => return Err(err.into()),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let err_resp = RpcResponse {
                    id: Value::Null,
                    ok: false,
                    result: None,
                    error: Some(format!("Invalid JSON request: {}", err)),
                };
                serde_json::to_writer(&mut out, &err_resp)?;
                out.write_all(b"\n")?;
                out.flush()?;
                continue;
            }
        };

        let resp = match handle_request(&mut state, &req.method, &req.params) {
            Ok(val) => RpcResponse {
                id: req.id,
                ok: true,
                result: Some(val),
                error: None,
            },
            Err(err) => RpcResponse {
                id: req.id,
                ok: false,
                result: None,
                error: Some(format!("{:#}", err)),
            },
        };

        serde_json::to_writer(&mut out, &resp)?;
        out.write_all(b"\n")?;
        out.flush()?;
    }

    Ok(())
}
