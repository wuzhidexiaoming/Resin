# Resin

Resin manages pools of upstream proxy nodes and exposes named routing platforms so clients can reach nodes through stable proxy identities.

## Language

**Subscription（订阅）**:
An upstream node source that populates the global pool and refreshes node membership and tags over time.
_Avoid_: Provider, feed, source list

**Node（节点）**:
An individual proxy outbound in the global pool, identified by its outbound configuration and labeled with one or more subscription-scoped tags.
_Avoid_: Proxy server, endpoint, instance

**Platform（平台）**:
A named routing entry point whose name serves as the client proxy identity and defines which nodes in the pool are eligible to carry its traffic.
_Avoid_: Group, channel, profile

**Regular Platform（普通平台）**:
A platform whose routing scope targets a dynamic group of nodes rather than a single pinned node.
_Avoid_: Multi-node platform, normal group, general platform

**Single-Node Platform（单节点专属平台）**:
A platform intentionally pinned to a single node rather than a dynamic multi-node pool, so its proxy identity always routes exclusively to that node.
_Avoid_: Short-code platform, dedicated group, node alias

**Unavailable Single-Node Platform（暂不可用专属平台）**:
A single-node platform whose target node still exists in the pool with an unchanged tag, but currently cannot carry traffic because the node is disabled, circuit-open, errored, or pending probe.
_Avoid_: Orphaned platform, stale platform, broken platform

**Orphaned Single-Node Platform（失效专属平台）**:
A single-node platform whose target node has been removed or renamed after a subscription refresh, leaving it matched to no node in the pool.
_Avoid_: Broken platform, dead platform, unavailable platform
