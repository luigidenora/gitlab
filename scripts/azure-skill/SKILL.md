---
name: azure-csv-export
description: Genera il CSV da importare in Azure DevOps (Boards) partendo da una lista di URL di issue/work item GitLab. Usare quando l'utente chiede di importare, esportare o convertire issue/work item/task GitLab in Azure, o chiede "il CSV per Azure" di una lista di issue.
---

# Export GitLab → CSV Azure DevOps

Tutto il lavoro lo fa lo script `azure-export.cjs` nella cartella di questa skill (stesso codice del comando Raycast "Export Issues to Azure CSV"). **Non** leggere le issue, **non** aprire il CSV, **non** riassumerne il contenuto: passa gli URL allo script e riporta il suo output.

Issue e task GitLab vengono importati allo stesso modo, come Product Backlog Item o Bug (Bug se il titolo contiene "bug"), mai come Task di Azure; il CSV è piatto, senza legami padre-figlio.

## Procedura

1. Esegui con il tool Bash un solo comando, incollando nel heredoc il testo dell'utente così com'è (URL in testo libero, uno o più per riga):

   ```bash
   node "<cartella della skill>/azure-export.cjs" <<'EOF'
   <testo con gli URL incollato dall'utente>
   EOF
   ```

   Con molti URL (più di ~50) scrivili prima in un file temporaneo e usa `--file <percorso>` al posto del heredoc.

2. Aggiungi opzioni **solo** se l'utente le chiede:
   - `--area "<Area Path>"`, `--iteration "<Iteration Path>"`, `--tags "a,b"`
   - `--comments history|description|none` (default `history`: commenti nel campo Discussion)
   - `--no-child-tasks` (non aggiungere i task figli delle issue elencate), `--no-videos` (non incorporare i video)
   - `--out "<cartella>"` (default: Downloads)

3. Riporta all'utente l'output dello script così com'è: percorso del CSV, conteggi e avvisi. Gli avvisi completi sono nel file `_warnings.txt` accanto al CSV: aprilo solo se l'utente lo chiede.

Per verificare a quale utente GitLab appartiene il token configurato (e se è un account di servizio): `node "<cartella della skill>/azure-export.cjs" --whoami`. Non stampa mai il token.

## Errori

- `Configurazione GitLab mancante`: l'utente deve compilare `instance` e `token` (token GitLab con scope `read_api`) nel `config.json` indicato nel messaggio. Non chiedere il token in chat.
- Errori di certificato (`SELF_SIGNED_CERT_IN_CHAIN` e simili): in `config.json` impostare `caCert` con il percorso del certificato della CA aziendale, oppure `ignoreCerts: true`.
