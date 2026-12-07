# Example research project

A small, benign workspace fixture. It shows the shape of a research workspace and is used by the
worker tool tests (`worker/tools/memory/memory.test.ts`) as known input with known expected output.

```text
research-project/
  sources/gpu-idle-notes.md   # a short source document to ingest
  expected-memory.json        # findings to record and the searches that must find them
```

## Try it by hand

With `LAB_WORKSPACE`, `LAB_WORKSPACE_DIR`, `LAB_KNOWLEDGE_DIR` and `LAB_CACHE_DIR` pointing at a scratch
workspace that contains a copy of `sources/`:

```bash
lab-tool memory_ingest '{"path":"sources/gpu-idle-notes.md","title":"GPU idle shutdown notes"}'
lab-tool memory_finding '{"claim":"The idle cutoff is 900 seconds.","status":"verified","evidence":"gpu-idle-notes.md, section Policy"}'
lab-tool memory_search '{"query":"idle cutoff seconds"}'
lab-tool memory_checkpoint_save '{"task":"idle-review","goal":"Summarise the idle policy","next_actions":["Check the watchdog tick interval"]}'
```

Everything in this directory is synthetic and safe to publish.
