import type { PortalEntry } from './shell/context.js';

declare global {
  namespace App {
    interface PageState extends PortalEntry {}
  }
}
