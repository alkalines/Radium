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
};
