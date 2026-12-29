import "@tanstack/react-router";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    /** Document title segment for this route. */
    pageTitle?: string;
    /**
     * `"bare"` renders the route without the harness Window (auth screens, the `/design`
     * reference, which brings its own Window). Defaults to the Window.
     */
    shell?: "window" | "bare";
    /**
     * Which Window screen owns the Panel (`docs/Interface_Design.md` §4). `home` connects the
     * Home tab; `session` hands the Panel to the open session Tabs, which the Window keeps mounted
     * itself (the route component renders nothing); `settings` wraps the route in the Settings
     * sidebar and connects no Tab; `admin` wraps the route in the Admin sidebar (the Settings
     * layout anatomy over instance sections) and connects no Tab; `playground` hands the Panel to
     * the Window's single Playground Tab (the route renders nothing, like the chat routes), so
     * leaving and returning keeps the workbench mounted; `dashboard` does the same for one
     * dashboard's own Tab. Unset routes render plainly in the Panel.
     */
    screen?: "home" | "session" | "settings" | "admin" | "playground" | "dashboard";
    /**
     * Settings pages whose content is a wide table (Activity, Telemetry) opt out of the 760px
     * settings column.
     */
    settingsWidth?: "wide";
  }
}
