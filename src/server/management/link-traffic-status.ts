import { attachLinkTraffic, type LinkStatusDto } from "../../link/status-projection";
import { childLinkTraffic, createLinkTrafficBook } from "../../link/traffic";
import type { LinkRouteState } from "./link-route-state";

export function attachLinkTrafficForState(dto: LinkStatusDto, state: LinkRouteState): LinkStatusDto {
  const home = dto.role === "home";
  const empty = createLinkTrafficBook(home ? "content-length" : "relayed");
  return attachLinkTraffic(dto, linkId => home ? state.listener.linkTraffic?.(linkId) ?? empty.snapshot(linkId) : childLinkTraffic.snapshot(linkId));
}
