import { UserLocation } from "./notifications";

export interface AppUser {
  id: string;
  name: string;
  /** Unique public handle shown to other users */
  username?: string;
  /** Download URL of the profile picture in Firebase Storage */
  photoURL?: string;
  email: string;
  pushToken: string;
  /**
   * Set by the Profile toggle. pushToken "" alone can't mean "off": new
   * accounts and server-pruned dead tokens are "" too, and those should
   * re-sync on launch. This flag is the only thing that blocks the re-sync.
   */
  pushDisabled?: boolean;
  role?: "admin" | null;
  /** Last known device location, used for geo-targeted alerts */
  location?: UserLocation | null;
  /** Opt-in to receive every alert regardless of geo-targeting */
  receiveAllNotifications?: boolean;
}