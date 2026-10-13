import { createCdpPageProfile } from "./cdp.mjs";
import { SSH_PROFILE_HELPERS } from "./ssh.mjs";

// Profile helpers create adapters; registering a name is always explicit.
export const PROFILE_HELPERS = Object.freeze({
  cdp: Object.freeze({ page: createCdpPageProfile }),
  ssh: SSH_PROFILE_HELPERS,
});
