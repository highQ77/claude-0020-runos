/**
 * RunCode 專案樹（左側檔案總管）
 */

import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

export interface TreeNode {
  name: string;
  path: string;
  dir: boolean;
  depth: number;
  expanded: boolean;
  children: TreeNode[] | null;
}

const HIDDEN = new Set([".git", ".DS_Store"]);

export class FileTree {
  root: TreeNode;
  items: TreeNode[] = []; // 目前看得到的節點（攤平）
  sel = 0;
  top = 0;

  constructor(public rootPath: string) {
    this.root = { name: basename(rootPath) || rootPath, path: rootPath, dir: true, depth: -1, expanded: true, children: null };
    this.refresh();
  }

  get current(): TreeNode | undefined {
    return this.items[this.sel];
  }

  private load(node: TreeNode) {
    try {
      node.children = readdirSync(node.path, { withFileTypes: true })
        .filter((e) => !HIDDEN.has(e.name))
        .map((e) => {
          const p = join(node.path, e.name);
          let dir = e.isDirectory();
          if (e.isSymbolicLink()) {
            try {
              dir = statSync(p).isDirectory();
            } catch {}
          }
          return { name: e.name, path: p, dir, depth: node.depth + 1, expanded: false, children: null };
        })
        .sort((a, b) =>
          a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
        );
    } catch {
      node.children = [];
    }
  }

  /** 重新讀取磁碟，保留展開狀態與目前選取 */
  refresh() {
    const expanded = new Set<string>();
    const walk = (n: TreeNode) => {
      if (!n.expanded) return;
      expanded.add(n.path);
      n.children?.forEach(walk);
    };
    walk(this.root);
    const selPath = this.current?.path;
    const reload = (n: TreeNode) => {
      this.load(n);
      for (const c of n.children!) {
        if (c.dir && expanded.has(c.path)) {
          c.expanded = true;
          reload(c);
        }
      }
    };
    reload(this.root);
    this.flatten();
    if (selPath) this.selectPath(selPath);
  }

  private flatten() {
    this.items = [];
    const walk = (n: TreeNode) => {
      for (const c of n.children ?? []) {
        this.items.push(c);
        if (c.dir && c.expanded) walk(c);
      }
    };
    walk(this.root);
    this.sel = Math.max(0, Math.min(this.sel, this.items.length - 1));
  }

  selectPath(p: string) {
    const i = this.items.findIndex((x) => x.path === p);
    if (i >= 0) this.sel = i;
    return i >= 0;
  }

  toggle(node: TreeNode) {
    if (!node.dir) return;
    node.expanded = !node.expanded;
    if (node.expanded && !node.children) this.load(node);
    this.flatten();
    this.selectPath(node.path);
  }

  /** →：展開資料夾；已展開就移到第一個子項目 */
  expand() {
    const n = this.current;
    if (!n?.dir) return;
    if (!n.expanded) this.toggle(n);
    else if (n.children?.length) this.sel++;
  }

  /** ←：收合資料夾；否則跳到上層資料夾 */
  collapse() {
    const n = this.current;
    if (!n) return;
    if (n.dir && n.expanded) this.toggle(n);
    else this.selectPath(dirname(n.path));
  }

  move(delta: number) {
    this.sel = Math.max(0, Math.min(this.items.length - 1, this.sel + delta));
  }

  ensureVisible(height: number) {
    if (this.sel < this.top) this.top = this.sel;
    if (this.sel >= this.top + height) this.top = this.sel - height + 1;
    this.clampTop(height);
  }

  clampTop(height: number) {
    this.top = Math.max(0, Math.min(this.top, this.items.length - height));
  }

  /** 展開到某個檔案並選取它 */
  reveal(path: string) {
    const rel = relative(this.root.path, path);
    if (!rel || rel.startsWith("..")) return false;
    let node = this.root;
    for (const part of rel.split(sep).slice(0, -1)) {
      if (!node.children) this.load(node);
      const child = node.children!.find((c) => c.name === part && c.dir);
      if (!child) break;
      child.expanded = true;
      if (!child.children) this.load(child);
      node = child;
    }
    this.flatten();
    return this.selectPath(path);
  }
}
