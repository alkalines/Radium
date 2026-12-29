/** Static server assets only. No model-controlled file path is resolved by Chatroom. */
export const systemSkills: Readonly<Record<string, string>> = {
  "radium-playground": `---
name: radium-playground
description: Use Radium Gateway models to make decisions, extract structured fields, or generate embeddings.
---
Start with radium list in radium_bash, or await tools.radium.list({}) in Code Mode. Use a model ID returned for the requested operation. If Radium tools are disabled or there is no matching model, say so.

radium_bash accepts one virtual command as its command string. It has no shell expansion, pipes, redirects, or access to Worker files. Replace MODEL in these examples:

    radium decisions --json '{"model":"MODEL","state":"The delivery arrived.","questions":{"received":{"type":"noul","instructions":"Has the delivery arrived?"}}}'
    radium extractions --json '{"model":"MODEL","state":"Ship to Lisbon.","fields":{"city":{"type":"text","instructions":"Destination city"}}}'
    radium embeddings --model MODEL --input "Ship to Lisbon."

In Code Mode pass the JSON body directly to tools.radium.decisions or tools.radium.extractions. For embeddings use await tools.radium.embeddings({model: "MODEL", input: "Ship to Lisbon."}). Check the returned status and body before using a result.`,
  "radium-dashboards": `---
name: radium-dashboards
description: Use for dashboard requests and links, including self-contained demos and live data. Create a draft the user can save, not an inline Rich UI reply.
---
A Radium dashboard opens in its own Tab. Only a successful create call gives the user a draft card with Save. A program in a chat fence does not. Only the user can save, share, lock, turn off or delete a dashboard.

1. Ask what decision the dashboard should support if that is unclear. Do not ask about layout.
2. Call guide. It returns the program language, the components and the tools queries and mutations may use. Do not write a program without it.
3. For a calculator, simulation, supplied program or labeled sample dashboard, use local values and controls. No MCP connection is needed. For live data, inspect the relevant read-only tools first. If the source is missing, explain what is needed instead of making up results.
4. Call create with a title and the complete program, without fences. Key figures first, then charts, then detail.
5. If create returns problems, fix those statements and call it again.
6. Tell the user the draft is unsaved and that they can save it from its card.

With Code Mode, call tools.dashboards.guide({}) first. Then pass the program as a template literal. Write a $ followed by { as \\\${ inside it:

    return await tools.dashboards.create({ title: "Budget", program: \`root = Col([Input($budget, "Budget", "number"), Title(@Format($budget, "currency"))])
$budget = 1000\` });

Without Code Mode, run virtual commands with radium_bash. Put programs in single quotes, because they use $ and double quotes. Write an apostrophe inside a program as '\\''.

    radium dashboards guide
    radium dashboards list
    radium dashboards create --title 'Open incidents' --program 'root = Col([Title("Open incidents")])'
    radium dashboards get --id DASHBOARD
    radium dashboards edit --id DASHBOARD --patch 'title = Title("Incidents")'

To change a dashboard, take its id from the link the user sent (/dashboards/ID), from list, or from a draft you made. Read it with get, then send edit only the statements that change. The first get or edit of a saved dashboard may wait for the user's permission. If they deny it, continue without it and do not ask again.`,
};
