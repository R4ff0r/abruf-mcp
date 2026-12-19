# abruf-mcp

Schlanker MCP-Server (Streamable HTTP, zustandslos) zum Abrufen öffentlicher Webseiten – als Custom Connector für claude.ai. Die geplanten Wettentracker-Aufgaben holen damit die Seiten aus dem Reiter Quellen, ohne dass für jede Seite eine Freigabe nötig ist.

Tools: `seite_abrufen` (Text, Tabellen als Zeilen, PDF, JSON, CSV; lange Seiten in Teilen), `seiten_abrufen` (bis 6 auf einmal), `links_finden`, `abruf_status`.

Schutz: nur http/https, keine internen Adressen (auch nach Weiterleitungen), höchstens 8 MB, 25 s Zeitlimit, 10 Minuten Zwischenspeicher.

## Render
- Runtime Node, Build `npm install`, Start `node server.mjs`, Instance Free, Region Frankfurt
- Umgebungsvariablen: `MCP_PATH` (geheimer Pfad, z. B. `/mcp-xxxxxxxx`); optional `GESPERRT` (Komma-Liste von Domains, die nie abgerufen werden) und `ERLAUBT` (Komma-Liste; leer = alle öffentlichen Seiten)
- Connector-URL in claude.ai: `https://<dienst>.onrender.com<MCP_PATH>`
- Statusseite: `/health` (auch für den Keep-alive-Ping)
