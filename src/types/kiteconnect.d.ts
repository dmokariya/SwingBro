// Minimal ambient types for the kiteconnect SDK. The bundled package ships no
// declarations and we only use a handful of methods, so this covers exactly
// those rather than pulling in an untyped dependency.
declare module "kiteconnect" {
  export interface AccessTokenResponse {
    access_token: string;
    public_token: string;
    user_id: string;
    [key: string]: unknown;
  }

  export class KiteConnect {
    constructor(apiKey: string);
    readonly apiKey: string;
    setAccessToken(accessToken: string): void;
    loginUrl(): string;
    requestAccessToken(
      requestToken: string,
      apiSecret: string
    ): Promise<AccessTokenResponse>;
  }
}
