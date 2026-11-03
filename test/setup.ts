// Every test file gets its own empty settings and cache folders, so a developer's real
// ~/.config/agentsdotsync/settings.json or ~/.cache/agentsdotsync never changes test results.
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.ADS_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-config-'))
process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))
