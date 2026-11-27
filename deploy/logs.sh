#!/usr/bin/env bash
# Show what the connector has been doing (Ctrl+C to stop).
cd "$(dirname "$0")/.." && sudo docker compose logs -f --tail 100 app
