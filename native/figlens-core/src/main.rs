mod container;
mod daemon;
mod index;
mod kiwi;

use anyhow::{bail, Result};
use std::env;
use std::path::PathBuf;
use std::time::{Instant, UNIX_EPOCH};

use crate::index::open_or_index_document;

fn main() -> Result<()> {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("daemon");

    match cmd {
        "daemon" => daemon::run_daemon(),
        "index" => {
            let file_path = args
                .get(2)
                .ok_or_else(|| anyhow::anyhow!("Usage: figlens-core index <file.fig> <cacheRoot>"))?;
            let cache_root = args
                .get(3)
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(env::var("HOME").unwrap_or_else(|_| "/tmp".into())).join(".cache/fig-lens"));

            let p = PathBuf::from(file_path);
            let md = std::fs::metadata(&p)?;
            let mtime_ms = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs_f64() * 1000.0)
                .unwrap_or(0.0);

            let t0 = Instant::now();
            let (doc, from_cache) = open_or_index_document(&p, &cache_root, None, md.len(), mtime_ms)?;
            let elapsed_ms = t0.elapsed().as_millis();

            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "docKey": doc.doc_key,
                    "fromCache": from_cache,
                    "elapsedMs": elapsed_ms,
                    "stats": doc.meta.stats,
                    "pages": doc.summary.pages.iter().map(|pg| serde_json::json!({
                        "id": pg.id,
                        "name": pg.name,
                        "screens": pg.screen_count,
                        "sections": pg.sections.len(),
                    })).collect::<Vec<_>>(),
                }))?
            );
            Ok(())
        }
        other => bail!("Unknown subcommand \"{}\". Expected \"daemon\" or \"index\".", other),
    }
}
