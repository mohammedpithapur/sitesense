# SiteSense: plant sensors that open the right Jira issue

SiteSense is an Atlassian Forge app for operations teams at industrial sites, such as food-waste digesters, biogas plants and water treatment works. It reads tank levels, temperatures, pH and flows, and opens a Jira issue when something needs a person. A Rovo agent then answers "what needs attention?" and writes the monthly client report into Confluence.

Codegeist 2026 entry. **Category: Apps for Specialized Industries.** Bonus prizes it targets: **Best Rovo agent** (Plant Ops Analyst) and **Best app with Atlassian MCP** (the same tools exposed through a `rovo:mcp` module).

## The problem

Plants already have sensors and alarm thresholds. Two things still go wrong:

1. **False alarms from bad data.** A stuck transmitter, a dead gateway or one garbage reading looks exactly like a real overflow. Crews learn to ignore alarms.
2. **Alarms live outside the work system.** An SMS goes to one phone, nobody owns it, and at month end someone rebuilds the client report by hand from a spreadsheet.

## What SiteSense does

- **Ingests readings** through a Forge web trigger (one JSON POST from any gateway, PLC export, n8n flow or script).
- **Checks data quality first.** Every reading is checked for stale, flatlined, out-of-range and spike data. A failed check becomes a **Sensor fault** issue (check the instrument), never a process alarm.
- **Raises process alarms with hysteresis.** Warning and critical limits, high or low, with a deadband so issues don't flap.
- **Warns early.** A least-squares trend says when a level will cross its limit. If that is within 4 hours, SiteSense opens an *Early warning* issue before anything is in alarm.
- **One issue per incident.** State changes add comments to the open issue. Recovery adds a closing comment, so there are no duplicates.
- **Issue panel** on every alert issue: live status, a 24-hour chart, the limits and the forecast.
- **Project page**: a plant overview with counts, a worst-first table and the alert project setting.
- **Catches slow calibration drift with a mass balance.** Flow meters and tank levels that are physically tied together (flow in = flow out + change in the tank) are checked against each other. A meter that drifts a few percent still reads normally, so every single-sensor check passes; the balance stops closing, and SiteSense names the meter most likely to blame and opens a *Calibration drift suspected* issue.
- **Rovo agent, Plant Ops Analyst**, with seven actions:
  - get sensor status
  - list active alerts
  - forecast a sensor
  - check data quality
  - publish the monthly report to Confluence
  - explain an alert issue
  - check a mass balance
- **Rovo MCP module** exposing five read-only tools to MCP clients.

## How SiteSense meets the two-part rule

**Real-world use.** Operations teams at digesters, biogas plants and water works already have sensors, but they lose time to false alarms from bad data and rebuild the monthly client report by hand. SiteSense turns readings into the right Jira issue, keeps sensor faults out of the process-alarm queue, and writes the report into Confluence.

**What is new.** The single-sensor checks (stale, stuck, out of range, spike) follow a published standard. The new part is the **cross-sensor mass-balance drift check**: it catches a meter that is slowly reading wrong while every one of its own readings still looks fine, and says which meter it is. In a benchmark of 1,080 synthetic plants (`npm run benchmark:drift`, seeds not used for tuning):

- Single-sensor checks caught **0%** of meters drifting by 3% or more.
- The mass-balance check caught **95%** of them, a median of **41 hours** after the drift began.
- It named the right meter in 57% of detections, and in 86% of the high-confidence ones.
- It raised a false drift flag in **1.3%** of 480 week-long runs with no drift, including real process changes.

Full tables: [docs/drift-benchmark.md](docs/drift-benchmark.md). These are synthetic results, a controlled comparison rather than a field trial.

## Architecture

```
gateway / script ──POST──▶ webtrigger (ingest) ──▶ Forge KVS (readings per sensor per day)
                                   │                         ▲
scheduledTrigger (every 5 min) ────┴──▶ evaluate ────────────┘
                                          │
                                          ├─▶ Jira REST: create issue / comment (labels: sitesense, sensor-<id>)
                                          └─▶ state per sensor (KVS)
Rovo agent + MCP ─▶ actions ─▶ same service layer ─▶ Confluence REST v2 (monthly report page)
UI Kit: jira:issuePanel + jira:projectPage ─▶ resolver ─▶ service layer
```

All logic lives in `src/core` and `src/service.js` as plain functions with injected storage and REST clients. That's why it is fully unit tested without an Atlassian site. `src/forge-adapters.js` is the only file that talks to Forge.

| Path | What it is |
|---|---|
| `manifest.yml` | Forge modules: webtrigger, scheduledTrigger, issue panel, project page, rovo:agent, rovo:mcp, 7 actions |
| `src/core/quality.js` | stale, flatline, out-of-range and spike checks (robust median/MAD) |
| `src/core/alerts.js` | state machine with deadband, Jira decision rules, messages |
| `src/core/forecast.js` | trend and time-to-threshold |
| `src/core/report.js` | monthly statistics and Confluence storage-format page |
| `src/service.js` | ingest, evaluateAll, status board, monthly report |
| `src/actions.js` | Rovo/MCP tool implementations (plain-text answers) |
| `src/index.js` | Forge handlers and UI resolvers |
| `src/frontend/*.jsx` | UI Kit issue panel and project page |
| `scripts/scenario.mjs` | synthetic 10-sensor plant (no real site data) |
| `scripts/simulate.mjs` | pushes the scenario to your deployed web trigger |
| `scripts/local-demo.mjs` | runs the whole pipeline locally with fake Jira/Confluence |

## Run it locally (no Atlassian account needed)

```
npm install
npm test             # 52 tests
npm run demo:local   # prints evaluations, issues it would open, and agent answers
```

Sample output is in `docs/local-demo-output.txt`.

## Deploy to your Atlassian site

1. Get a free Atlassian Cloud developer site (go.atlassian.com/cloud-dev) with Jira and Confluence. Turn on Rovo for the site if it isn't already on.
2. Create an Atlassian API token, then install the CLI and log in:
   ```
   npm install -g @forge/cli
   forge login
   ```
3. In this folder, either run `./scripts/deploy.sh` (it registers the app, generates and sets the ingest token, lints, deploys and installs), or do it by hand:
   ```
   npm install
   forge register              # replaces the placeholder app id in manifest.yml
   forge variables set --encrypt SITESENSE_INGEST_TOKEN <a long random string>
   forge deploy
   forge install               # pick your site; install into Jira, then again into Confluence
   forge webtrigger create     # pick sitesense-ingest and copy the URL
   ```
4. In Jira, create a project with key `OPS`, or open **Apps → SiteSense** in any project and set the alert project.
5. Load the demo plant. Either press **Load demo plant** on the SiteSense project page (no token needed), or stream it from your machine:
   ```
   SITESENSE_URL=<webtrigger url> SITESENSE_INGEST_TOKEN=<token> npm run simulate
   ```
   Add `-- --live` to keep streaming a reading every 10 seconds while you record.

   Demo readings go stale after 30 minutes. Press **Reload demo plant** for fresh ones.
6. Open Rovo chat, pick **Plant Ops Analyst**, and try the conversation starters.

Run `forge lint` before deploying (it needs a logged-in CLI). It currently reports no errors and one warning: `app.rovo` becomes a required manifest field on 5 January 2027.

## Sending real data

`POST` JSON to the web trigger URL with header `x-sitesense-token: <token>`:

```json
{
  "sensors": [{ "id": "DG-02", "name": "Digester 2 level", "site": "North plant", "unit": "%",
                "range": {"min": 0, "max": 100}, "warnHigh": 80, "critHigh": 90, "deadband": 2 }],
  "readings": [{ "sensorId": "DG-02", "ts": "2026-12-10T11:55:00Z", "value": 81.4 }]
}
```

Sensors only need to be sent once (or when limits change). Readings can be batched (up to 5,000 per call). Low limits use `warnLow` and `critLow`.

To turn on the mass-balance check, declare which meters belong together, once, in the same call or a later one (the sensors must already be registered):

```json
{
  "balances": [{ "id": "HT-BAL", "name": "Hydrolysis tank balance", "site": "South plant",
                 "inflows": ["FI-101"], "outflows": ["FI-102"],
                 "storage": { "sensorId": "LT-101", "volumePerUnit": 4 }, "tolerance": 0.02 }]
}
```

`volumePerUnit` is the tank volume per level unit (here 4 m³ per %). `tolerance` is how far the balance may be out before it counts (0.02 = ±2%). A group needs at least one inflow and an outflow or a storage level.

## Limits and honest notes

- Storage is Forge KVS with one value per sensor per day. That fits about a few dozen sensors at 5-minute resolution. For hundreds of sensors, move readings to Forge SQL.
- The scheduled trigger runs every 5 minutes. Posting data also triggers an immediate evaluation.
- The forecast is a straight-line trend. It is deliberately simple and explainable, and it says so when the fit is noisy.
- The mass-balance check needs the meters in a group to share one time base and the tank's volume per level unit. It won't flag a drift smaller than its tolerance (±2% by default), and it can be fooled by unmetered streams, foam or density changes that the benchmark doesn't model.
- The spike check can briefly flag the first reading of a genuine step change (a pump starting). It clears within minutes; see the benchmark notes.
- Tested on a live Atlassian site (22 December 2026): the production deploy, installation into Jira and Confluence, the project page, loading the demo plant, opening its five Jira issues, the five-minute scheduled check, the issue panel, publishing a monthly report to Confluence through the agent, and the Plant Ops Analyst Rovo agent answering "What needs attention right now?" and "Is the hydrolysis tank balance closing?" from the demo plant data.
- Not yet confirmed on a live site: the **Reload demo plant** button, the MCP module and the ingest web trigger. Apart from the MCP connection, their logic is covered by the unit tests or the local demo, which use stand-ins for Jira and Confluence.

## License

MIT
