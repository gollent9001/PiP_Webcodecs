.PHONY: serve test cert

serve:
	node server.mjs

test:
	node tests/test-demuxer.mjs
	node tests/test-playlist.mjs

cert:
	@echo "Uso: ./scripts/generate-cert.sh <IP_DEL_PC>"
