/**
 * Pi's own credential file, home-relative: the API keys and OAuth tokens
 * `/login` saves. Klyro's own Pi runs never read it (they get an agent folder
 * of their own), but every session denies it (src/runtimes/credentials.ts).
 * A leaf file: it imports nothing.
 */
export const LOCAL_PI_CREDENTIAL_PATHS: readonly string[] = ["~/.pi/agent/auth.json"];
