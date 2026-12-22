# Testing SiteSense (for judges)

You don't need any hardware or data. Everything below uses a synthetic plant.

1. Install SiteSense from the installation link into Jira and Confluence on your test site.
2. In Jira, create a project with key **OPS** (any template), or use an existing project and set its key in step 3.
3. In any Jira project, open **Apps → SiteSense**. If your alert project isn't OPS, type its key under **Settings** and press **Save**.
4. Press **Load demo plant**. SiteSense loads a synthetic plant of 10 sensors (24 hours of readings, and 3 days for the hydrolysis tank) and evaluates it straight away. You should see:
   - Digester 2 level: **Critical** (it has been filling and crossed 90 %).
   - Buffer tank level: **Sensor fault** (the transmitter is stuck on one value).
   - Feed tank level: **Sensor fault** (one impossible 180 % reading).
   - Biogas flow: **Sensor fault** (it stopped reporting).
   - Hydrolysis inlet flow: **Normal** on its own, but the **Hydrolysis tank balance** shows *Calibration drift suspected*. The inlet meter has drifted to read about 4.5% high. Every reading looks fine by itself; only the balance with the outlet meter and the tank level gives it away, and SiteSense names the inlet meter as the likely cause.
   - Five new issues in the alert project, one per problem. Sensor faults are filed separately from process alarms, so nobody drains a tank because of a broken gauge.
5. Open the Critical issue. The **SiteSense** panel shows the last 24 hours as a chart, the limits and the forecast.
6. Open Rovo chat, choose **Plant Ops Analyst**, and try:
   - "What needs attention right now?"
   - "Will digester 2 overflow in the next 4 hours?"
   - "Which sensors can't be trusted today?"
   - "Is the hydrolysis tank balance closing?"
   - "Write this month's operations report in the OPS space" (needs a Confluence space with key OPS; it creates a page).
7. The same tools are also exposed through SiteSense's Atlassian MCP server module.

The demo button only works on a site with no real SiteSense sensors, so it never mixes fake readings into real data. The demo readings go stale 30 minutes after loading, as real ones would, and every sensor then becomes a sensor fault. Press **Reload demo plant** to get fresh readings; it reuses the issues that are still open.
