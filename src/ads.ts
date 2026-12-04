#!/usr/bin/env node
// `ads <profile> [claude args…]`: the short launcher (same as `adsync run`). Kept tiny so starting claude is fast.
import { adsMain } from './core/profiles/cli.js'

process.exitCode = await adsMain(process.argv.slice(2))
