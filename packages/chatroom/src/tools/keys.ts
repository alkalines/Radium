/** Query keys of the `tools.*` procedures that writes invalidate. */

export function mcpServersKey(workspace: string) {
  return { path: ["tools", "mcpServers"], input: { workspace } };
}

export function defaultsKey(workspace: string) {
  return { path: ["tools", "defaults"], input: { workspace } };
}

export function exaKeyKey(workspace: string) {
  return { path: ["tools", "exaKey"], input: { workspace } };
}

export function chatToolsKey(chatId: string) {
  return { path: ["tools", "chatTools"], input: { chatId } };
}

/** Every chat's tools, for changes that touch many chats (a deleted MCP server). */
export const ALL_CHAT_TOOLS_KEY = { path: ["tools", "chatTools"] };
