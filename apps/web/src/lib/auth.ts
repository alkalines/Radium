import { authClient } from "./auth-client";
import { serverOrigin } from "./server-origin";

type GetSessionParams = {
  headers?: Headers;
  baseURL?: string | URL;
};

const getSessionPath = "/api/auth/get-session";

/**
 * The slice of Better Auth's server `auth.api` that Better Auth UI's `ensureSessionServer` calls,
 * implemented over HTTP because Better Auth itself runs in packages/server.
 *
 * With `baseURL` (SSR: the page's origin) the visitor's cookie goes straight to packages/server,
 * announcing the public host so the session resolves as it would through the `/api` proxy. Without
 * it (browser) the Better Auth client asks the same-origin proxy.
 */
export const auth = {
  api: {
    async getSession(params?: GetSessionParams) {
      if (params?.baseURL) {
        const origin = new URL(params.baseURL);
        const headers = new Headers();
        const cookie = params.headers?.get("cookie");
        if (cookie) headers.set("cookie", cookie);
        headers.set("x-forwarded-host", origin.host);
        headers.set("x-forwarded-proto", origin.protocol.slice(0, -1));

        const response = await fetch(new URL(getSessionPath, serverOrigin()), { headers });
        if (!response.ok) return null;
        return response.json();
      }

      const { data } = await authClient.getSession({
        fetchOptions: {
          headers: params?.headers,
        },
      } as any);

      return data;
    },
  },
};
