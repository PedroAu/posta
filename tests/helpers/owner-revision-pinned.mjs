import {createHash} from 'node:crypto';
import {chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backup} from 'node:sqlite';
import {canonicalMainCheckpointV2AnchorBytes} from '../../server/intake/main-checkpoint-v2-anchor.mjs';

// Copy both signed synthetic checkpoints to private, closed files. A fresh
// selection is necessary because the target anchor includes the real inode.
export async function pinSnapshots(t, pair) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'owner-revision-'));
  const opened = [];
  t.after(() => {
    for (const fd of opened) closeSync(fd);
    rmSync(dir, {recursive:true, force:true});
  });
  async function pin({db, integrityKey, anchorBytes}, name) {
    const path = join(dir, name);
    await backup(db, path);
    chmodSync(path, 0o400);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    opened.push(fd);
    const {dev, ino} = fstatSync(fd, {bigint:true});
    const anchor = canonicalMainCheckpointV2AnchorBytes({...JSON.parse(anchorBytes),
      mainDev:String(dev), mainIno:String(ino)});
    return {path, fd, integrityKey, anchorBytes:anchor};
  }
  const source = await pin(pair.source, 'previous.sqlite');
  const target = await pin(pair.target, 'main.sqlite');
  const {mainDev, mainIno} = JSON.parse(target.anchorBytes);
  const anchorSha256 = createHash('sha256').update(target.anchorBytes).digest('hex');
  return {...pair, source, target, selection:{...pair.selection, mainDev, mainIno, anchorSha256}};
}
