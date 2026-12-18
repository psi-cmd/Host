import fs from "node:fs";
import { fileURLToPath } from "node:url";

// The product name clients show, for example on the OAuth consent screen.
export const HOST_DISPLAY_NAME = "Host";
export const HOST_ICON_PATH = "/assets/host-icon.png";
export const HOST_ICON_FILE = fileURLToPath(new URL("../assets/host-icon.png", import.meta.url));
const embeddedIcon = "data:image/png;base64," + fs.readFileSync(HOST_ICON_FILE).toString("base64");

// HTTPS gateways can advertise a same-origin URL. Local/stdio clients and
// tunnel transports use the embedded copy: no public origin is needed.
export function hostIcons(publicOrigin) {
  const origin = publicOrigin ? new URL(publicOrigin) : null;
  return [{
    src: origin?.protocol === "https:" ? new URL(HOST_ICON_PATH, origin).href : embeddedIcon,
    mimeType: "image/png",
    sizes: ["64x64"],
  }];
}
