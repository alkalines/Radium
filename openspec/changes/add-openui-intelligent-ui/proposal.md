# Proposal

## Why

Charts and forms belong alongside the explanation. Calling a rendering tool adds a model step and can bury the result in a Code Mode trace. OpenUI decides how replies render, so storing it as a tool set was wrong: turning it on or off for one chat froze that chat's whole tool selection. The model also got syntax but little guidance on when UI helps or how to present data well.

## What Changes

Make Rich UI a chat render mode instead of a tool. Each chat follows the workspace default (on unless the owner turns it off) or its own override. Users change it from the Composer's + menu, and owners change the default in Chat defaults. OpenUI leaves the Tools dialog, Tools settings and the tool set registry. The assistant can mix Markdown and fenced OpenUI in its reply.

Render new replies with OpenUI's Intelligent UI library, the port of ChatGPT's Intelligent UI. It adds media cards, carousels, KPI layouts, steppers, richer charts and data functions. Earlier replies keep their original libraries. The library's risky parts get Radium boundaries:

- **Images** load through an anonymizing, SSRF-guarded server proxy.
- **HTML views** run only while a workspace switch (off by default) allows them.
- **Links** and `@OpenUrl` go through the same confirmation dialog as Markdown links.
- **YouTube** plays in a sandboxed no-cookie embed.

Form values travel visibly in the user's next message. Remove waiting forms and rendering calls from both tool inventories. The model guidance covers when to use UI, how a reply is structured, honest data and units, and Radium's own rules, ahead of the library's composition rules and examples.

Repair programs that do not render. Models sometimes swap arguments or stop midway, and the user then saw source code. A small model chosen in Chat defaults, like the title model, now corrects the program before the reply ends. While a reply streams, its UI grows in place: it no longer disappears and comes back between tokens, which moved the reader's scroll position.

## Capabilities

### Modified Capabilities

- `chatroom`: the Rich UI render mode, inline responses, guidance, validation, repair and sealed history.
- `interface-design`: steady progressive rendering, inert fallback, proxied media, confirmed links and HTML views behind a switch.
- `gateway`: completion across filtered frames.

## Impact

`packages/contracts` owns the response format values and workspace settings. `packages/platform` stores the workspace defaults, the HTML view switch, the repair model and the chat override, and a rate limit. `packages/gateway` classifies addresses for SSRF guards, validates the repair model choice and keeps the streaming fix. `packages/chatroom` owns generation guidance, the chat procedures, validation, repair and the image proxy route. `apps/web` renders the response and the controls, and adds the pinned `@openuidev/intelligent-ui-library` 0.0.6 dependency. Out of scope: repairing replies saved before repair existed, native rendering, UI-side data tools and persistent dashboards, which have their own change.
