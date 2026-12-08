// lib/moments-db.ts
// IndexedDB persistence layer for Moments (朋友圈) posts & comments via Dexie.js.
// Per-record rows behind the synchronous in-memory cache in moments-storage.ts,
// replacing the previous monolithic kv JSON blobs (which rewrote the whole
// array on every like/comment). Same pattern as chat-db.ts.

import Dexie from "dexie";
import { createResilientDexieHandle } from "./dexie-resilient";
import type { MomentPost, MomentComment } from "./moments-types";

/** 代码声明的库版本；以后新增 schema 时同步 +1。 */
const MOMENTS_DB_VERSION = 1;

class MomentsDatabase extends Dexie {
    posts!: Dexie.Table<MomentPost, string>;
    comments!: Dexie.Table<MomentComment, string>;

    // 版本从构造参数传进来：恢复/导入备份会把 AiPhoneMomentsDB 抬到 1 以上
    // （lib/data-management/idb.ts 的 ensureStores 用「当前版本 + 1」建表），
    // 固定版本号的实例一 open 就是 VersionError，朋友圈整个读不出来。
    constructor(version: number = MOMENTS_DB_VERSION) {
        super("AiPhoneMomentsDB");
        this.version(version).stores({
            posts: "id, authorId, createdAt",
            comments: "id, postId, createdAt",
        });
    }
}

// 必须是 let + live binding：版本对齐后实例会换代，外部模块读到的
// momentsDb 也得跟着换（否则它们还在用那个已经 closed 的旧实例）。
const momentsDbHandle = createResilientDexieHandle<MomentsDatabase>({
    name: "AiPhoneMomentsDB",
    declaredVersion: MOMENTS_DB_VERSION,
    create: (version) => new MomentsDatabase(version),
    onSwap: (next) => { momentsDb = next; },
});
export let momentsDb = momentsDbHandle.current;

/** Load all posts & comments for the in-memory caches. No legacy migration. */
export async function initMomentsDb(): Promise<{ posts: MomentPost[]; comments: MomentComment[] }> {
    if (typeof window === "undefined") return { posts: [], comments: [] };
    // 先按库里真实版本对齐实例：版本被抬高时直接用声明版本的实例读只有 VersionError。
    await momentsDbHandle.ensure();
    try {
        const [posts, comments] = await Promise.all([
            // Newest-first, to match the runtime invariant: addMomentPost unshifts,
            // and the feed / action-parser assume loadMomentPosts() is newest-first.
            // Plain toArray() would return primary-key (id) order = oldest-first.
            momentsDb.posts.orderBy("createdAt").reverse().toArray(),
            momentsDb.comments.toArray(),
        ]);
        return { posts, comments };
    } catch (err) {
        console.warn("[MomentsDB] load failed:", err);
        return { posts: [], comments: [] };
    }
}

// ── Per-record persistence (fire-and-forget) ──

export function dbPutPost(post: MomentPost): void {
    momentsDb.posts.put(post).catch(err => console.warn("[MomentsDB] put post failed:", err));
}

export function dbDeletePost(id: string): void {
    momentsDb.posts.delete(id).catch(err => console.warn("[MomentsDB] delete post failed:", err));
}

export function dbPutComment(comment: MomentComment): void {
    momentsDb.comments.put(comment).catch(err => console.warn("[MomentsDB] put comment failed:", err));
}

export function dbDeleteComment(id: string): void {
    momentsDb.comments.delete(id).catch(err => console.warn("[MomentsDB] delete comment failed:", err));
}

export function dbDeleteCommentsByPost(postId: string): void {
    momentsDb.comments.where("postId").equals(postId).delete()
        .catch(err => console.warn("[MomentsDB] delete post comments failed:", err));
}

// ── Whole-collection replace (for the array-level save APIs) ──

export function dbReplacePosts(posts: MomentPost[]): void {
    momentsDb.transaction("rw", momentsDb.posts, async () => {
        await momentsDb.posts.clear();
        await momentsDb.posts.bulkPut(posts);
    }).catch(err => console.warn("[MomentsDB] replace posts failed:", err));
}
