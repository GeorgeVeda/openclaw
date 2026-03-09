# OpenClaw Quick Runbook (Mac mini)

## Goal

If OpenClaw chat stops responding, determine in <2 minutes whether the issue is:

- Provider (Anthropic key / API) OR
- Local Gateway/WS/UI

## Facts

- Gateway URL: http://127.0.0.1:18789
- Gateway LaunchAgent: ~/Library/LaunchAgents/ai.openclaw.gateway.plist
- Env file (source of truth): ~/.config/openclaw/openclaw.env
- Provider probe script: /tmp/anthropic_probe.mjs
- Provider health log: ~/Library/Logs/anthropic-healthcheck.log
- Gateway logs:
  - ~/Library/Logs/openclaw-gateway.out.log
  - ~/Library/Logs/openclaw-gateway.err.log
  - /tmp/openclaw/openclaw-\*.log

## 2-Minute Procedure (copy/paste)

1. Provider Proof (Anthropic):
   /Users/george/.nvm/versions/node/v22.22.0/bin/node /tmp/anthropic_probe.mjs
   - status 200 => provider OK
   - status 401/403 => key invalid
   - status 429/5xx => provider degraded/outage

2. Gateway Listening:
   lsof -nP -iTCP:18789 -sTCP:LISTEN

3. Restart Gateway:
   launchctl kickstart -k gui/$(id -u)/ai.openclaw.gateway

4. If UI disconnects:
   Check /tmp/openclaw latest log for token_mismatch / unauthorized / config invalid:
   LATEST="$(ls -1t /tmp/openclaw/openclaw-*.log 2>/dev/null | head -n 1)"; tail -n 120 "$LATEST" | egrep -i 'token_mismatch|unauthorized|config invalid|invalid config|enoent|eaddrinuse|anthropic|claude|error' | tail -n 80
