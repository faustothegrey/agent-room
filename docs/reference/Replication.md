# Replication

This file covers replicating closed sprints between peer agent-room servers. Domain map: [Replication](../maps/Replication.md).

## Replicate sprints between nodes

### Scope and pairing

- Replication covers only the server's launch room (its `--cwd`, or agent-room itself from the Dock app): a `--peer` address names a whole server, not one of its rooms, so rooms added with **Open room in folder…** have no peer (shown in their Peers panel) and get no `.agent-room/`.
- Start each server with a stable node name and the peer server's address:

  ```sh
  node src/cli.mjs --node Mac --peer Pi=http://192.168.1.21:5566
  node src/cli.mjs --node Pi --peer Mac=http://192.168.1.20:5566
  ```

- In **Peers…** (in the room's **`<folder name> ▾`** menu), choose **Pair with …**, verify both root folders, and confirm. A different established room ID is refused. Node names are kept in storage and cannot be changed there.
- With `--peer`, an occupied port stops startup (without peers, the usual free-port fallback applies). Without `--node` or `--peer`, no replication module or storage is loaded.

### Snapshots and background sync

- Each successful Close saves one snapshot to separate Git storage in `<root>/.agent-room/` and sends it to paired peers. Open and paused sprints are not captured or sent; while reopened, peers retain the last closed copy until the next Close.
- Source files and the project's Git index are not replicated. Transcripts are included even if the project's ignore rules exclude them. A saving error leaves sprint files in place.
- Sending runs in the background; unreachable peers retry while the sprint remains closed, with a delay capped at 5 minutes (including after restart).

### Viewing received sprints and leases

- Received-only sprints appear under **Received from peers** (folded by default) in **Boards** with the peer name and `⋯` actions **View chat** and **Peek files**; mixed sprints keep one local row with **Peek files** and **View chat** for the peer version. `ⓘ` on each row shows node details on hover or keyboard focus.
- **View chat** opens the peer's conversation read-only without starting or stopping agents; **Back to `<node>`'s line** returns to the local conversation when a local line exists. The header keeps Restart and Quit room in its menus, and **Peers…** stays in the room menu.
- New received rounds do not change an open View. Each browser pins its selected snapshot: Back releases it, and closing or reloading releases it after 2 minutes without renewal (a suspended or disconnected page must select View again once its lease expires).
- The latest snapshot and all open, leased Views are kept; older snapshot folders are deleted while their commits remain in Git. There is no Continue, reconciliation, or Fork here. Replication has been tested locally; LAN and Raspberry Pi validation remain separate deployment checks.
