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
description: Draft a dashboard of live MCP data for the user to save, or change a dashboard they already saved. Use when they ask for a dashboard, or link to one.
---
A dashboard is a page the user opens again later. It reloads its own data from the workspace's MCP tools. You draft it; only the user can save, share, lock, turn off or delete it.

1. Ask what decision the dashboard should support if that is unclear. Do not ask about layout.
2. Call guide. It returns the program language, the components and the tools queries and mutations may use. Do not write a program without it.
3. Call the MCP tools you plan to query and look at the shape of their results.
4. Call create with a title and a program whose queries call those same tools. Key figures first, then charts, then detail.
5. If create returns problems, fix those statements and call it again.
6. Tell the user the draft is unsaved and that they can save it from its card.

With Code Mode, steps 3 and 4 fit in one execute call, and the program is a template literal. Write a $ followed by { as \\\${ inside it:

    const issues = await tools.github.list_issues({ state: "open" });
    return await tools.dashboards.create({ title: "Open incidents", program: \`root = Col([...])\` });

Without Code Mode, run virtual commands with radium_bash. Put programs in single quotes, because they use $ and double quotes. Write an apostrophe inside a program as '\\''.

    radium dashboards guide
    radium dashboards list
    radium dashboards create --title 'Open incidents' --program 'root = Col([Title("Open incidents")])'
    radium dashboards get --id DASHBOARD
    radium dashboards edit --id DASHBOARD --patch 'title = Title("Incidents")'

To change a dashboard, take its id from the link the user sent (/dashboards/ID), from list, or from a draft you made. Read it with get, then send edit only the statements that change. The first get or edit of a saved dashboard may wait for the user's permission. If they deny it, continue without it and do not ask again.`,
};
