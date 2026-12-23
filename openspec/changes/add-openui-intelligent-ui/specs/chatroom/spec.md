# Chatroom spec delta

## ADDED Requirements

### Requirement: Rich UI is a chat render mode

Each chat SHALL have a response format, either Markdown or Rich UI. A chat follows the workspace default unless it has its own override. The workspace default SHALL be Rich UI until the owner changes it. The response format SHALL apply whether or not the model supports tools.

#### Scenario: New chat follows the workspace default

- **WHEN** a member starts a chat in a workspace whose owner never changed the response format
- **THEN** replies may include Rich UI

#### Scenario: Chat override

- **WHEN** a chat manager turns Rich UI off for one chat
- **THEN** later replies in that chat use Markdown only, the chat's tools stay as they were, and other chats keep the workspace default

#### Scenario: Override matches the default

- **WHEN** a chat manager picks the same response format as the workspace default
- **THEN** the chat follows the default, including later changes to it

### Requirement: Response format is separate from tools

Only the workspace owner SHALL change the default response format, and only chat managers SHALL change a chat's override. Changing the response format SHALL NOT change the chat's tool selection, and the Tools dialog and Tools settings SHALL NOT list OpenUI.

#### Scenario: Shared chat members

- **WHEN** a member opens a shared chat whose manager changed the response format
- **THEN** the member sees the same response format, and cannot change it without manage rights

#### Scenario: Tools stay untouched

- **WHEN** a chat manager switches a chat that follows the workspace tool defaults to Markdown
- **THEN** the chat still follows the workspace tool defaults

### Requirement: Optional inline assistant responses

When Rich UI is on, the turn model MAY interleave Markdown with complete fenced `openui-lang` programs. Rendering a valid program SHALL require no extra generation, and Chatroom SHALL expose no rendering tool, either directly or through Code Mode.

#### Scenario: Enabled reply

- **WHEN** Rich UI is on for a chat
- **THEN** the model gets instructions for the registered components, the allowed actions and optional fenced responses, and can still answer in Markdown alone

#### Scenario: Disabled reply

- **WHEN** the chat's response format is Markdown
- **THEN** the prompt omits Rich UI guidance and new replies show fences as ordinary Markdown

#### Scenario: Model receives the supported library

- **WHEN** Rich UI is on for a response
- **THEN** the guidance describes the same layouts, text, media, charts, tables, controls, functions and actions the client can render, with complete examples and no data fetching or tool actions

### Requirement: Interactive HTML views are a workspace switch

Rich UI SHALL offer sandboxed HTML views, which can run scripts, only while the workspace owner has turned them on. The switch SHALL be off by default. With it off, the guidance SHALL not mention HTML views and a program using one SHALL stay inert. Turning it off later SHALL stop earlier replies from running their HTML views.

#### Scenario: Switch off

- **WHEN** the workspace has not turned HTML views on
- **THEN** the model is not offered HTML views, and a reply that uses one shows its source instead of running it

#### Scenario: Switch turned off after use

- **WHEN** an owner turns HTML views off after a reply used one
- **THEN** that reply shows a note in place of the view, and the rest of its UI still renders

### Requirement: Rich UI guidance favors clear, honest presentation

When Rich UI is on, the guidance SHALL tell the model:

- when UI adds understanding and when Markdown is better;
- to answer first, put the detail in the UI and close with a short takeaway;
- which component suits which shape of data;
- to keep figures sourced, label units and mark illustrative data;
- that UI cannot fetch data or run tools after the reply ends.

Every example in the guidance SHALL pass validation and render with the client library.

#### Scenario: Guidance examples stay renderable

- **WHEN** the component library or the guidance changes
- **THEN** every example program in the guidance validates on the server and renders on the client without the fallback source block

### Requirement: Programs that do not render are repaired

When a Rich UI reply contains a program that would not render, Chatroom SHALL ask a repair model to correct it before the reply ends. The assistant SHALL keep writing and running tools while a repair runs, and readers SHALL learn the outcome of each repair when it ends. A correction SHALL pass the same validation as any program before it is shown. A failed repair SHALL NOT fail, change or indefinitely delay the reply.

#### Scenario: Swapped arguments

- **WHEN** a reply calls a function with its arguments in the wrong order
- **THEN** the repair model gets the program and the problems found, and the corrected program shows in place of the original in the live reply and in history

#### Scenario: Program cut off midway

- **WHEN** a reply's text ends inside a program
- **THEN** the program is repaired like any other

#### Scenario: Only the closing fence is missing

- **WHEN** a reply's text ends after a complete program without its closing fence
- **THEN** the program renders without a repair model call

#### Scenario: Repair ends during a long tool call

- **WHEN** a repair ends while the assistant writes nothing
- **THEN** readers get its outcome then, not with the assistant's next output

#### Scenario: Repair does not help

- **WHEN** the repair model fails, takes longer than a minute or answers twice with a program that still does not render
- **THEN** the reply is saved as written and the program shows its source

#### Scenario: User stops the reply during a repair

- **WHEN** the user stops the reply while a program is being repaired
- **THEN** the repair stops and the reply is saved as written

#### Scenario: Follow-up turn

- **WHEN** the user continues a chat that has a repaired program
- **THEN** the turn model reads the corrected program

### Requirement: Repair model is a workspace choice

The repair model SHALL be the workspace's Rich UI repair model, else its default model, else the chat's own model. Only the workspace owner SHALL choose the Rich UI repair model, from the chat models the workspace can route.

#### Scenario: Owner picks a small model

- **WHEN** the owner sets a Rich UI repair model and a later reply contains a broken program
- **THEN** that model corrects the program, whichever model wrote the reply

#### Scenario: Chosen model is no longer available

- **WHEN** the workspace can no longer route the chosen model
- **THEN** the setting reads as unset, and the chat's own model corrects broken programs until it is routable again

### Requirement: Validate inline programs

The server SHALL validate finished programs without executing them, and SHALL reject every program the client would not render and no program it would. A program SHALL remain inert if it is over 32 KiB or incomplete, if its arguments do not match the component library, or if it uses an unknown component or function, a data query or mutation, or an action other than `@ToAssistant`, `@Set`, `@Reset` or `@OpenUrl`.

#### Scenario: Data with capitalized names

- **WHEN** a program's data has keys that look like component names, such as `{Hotel: "Platzl"}`
- **THEN** the program renders

#### Scenario: Examples and untrusted data

- **WHEN** a fence appears inside a code example, user message or tool result
- **THEN** it never becomes interactive UI

### Requirement: Preserve inline programs in history

Chatroom SHALL preserve the original assistant text, the library version, the repairs and whether the turn allowed HTML views through sealed history, fork and revert, even if the chat's response format changes later. A saved program SHALL be validated again, against its own library version, each time it is shown.

#### Scenario: History preserves a mixed response

- **WHEN** a user reopens a reply containing prose, a valid program and an invalid program that was not repaired
- **THEN** the valid program renders in place, the invalid one shows source and the prose remains readable

#### Scenario: Earlier Rich UI replies after switching to Markdown

- **WHEN** a chat switches to Markdown after earlier Rich UI replies
- **THEN** the earlier replies still render their programs

#### Scenario: Earlier library versions

- **WHEN** a user reopens a reply generated with an earlier component library
- **THEN** it renders with that library's components
