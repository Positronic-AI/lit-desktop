// This computer's name, as its link to a server announces it. (The id and name
// keys date from "remote access", the desktop-held pipe that the hands service
// replaced; the name is kept so a computer named then keeps its name.)
import { brand } from "./brand";

const DEVICE_NAME_KEY = "lit-remote-device-name";

export function getDeviceName(): string {
  return localStorage.getItem(DEVICE_NAME_KEY) || `${brand.displayName} desktop`;
}

/** True when the person named this device; the default is only a display label. */
export function hasDeviceName(): boolean {
  return !!localStorage.getItem(DEVICE_NAME_KEY);
}
