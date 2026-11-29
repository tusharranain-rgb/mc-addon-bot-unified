# resources/

Runtime support loaded by both clients - everything here is resolved dynamically, nothing version-specific is hard-coded:

| File | What it is | Source of truth |
| --- | --- | --- |
| `codec.js` | dynamic packet codec - packet ids, payload layouts, encode/decode for any protocol | `minecraft-data` |
| `blockstates/versionmap.json` | protocol number ↔ MC version ↔ Sonar version | Sonar's `ProtocolVersion.java` |
| `blockstates/blockheights.json` | collision-block height per block-state id, per Sonar version | Sonar's `BlockType.java` |

The clients load the codec with
`require(path.join(__dirname, 'resources', 'codec.js'))` - see the top of
`bypass-dynamic.js` / `bypass-mineflayer.js`.
