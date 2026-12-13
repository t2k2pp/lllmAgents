import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileEditTool, fileEditToolWithBatch } from "../../src/tools/definitions/file-edit.js";

// docs/headless-worker-efficiency-design.md §4.3
const roots: string[] = [];

function tempFile(name: string, content: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "file-edit-batch-"));
  roots.push(root);
  const file = path.join(root, name);
  fs.writeFileSync(file, content, "utf-8");
  return file;
}

afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe("file_edit の edits 配列", () => {
  it("前から順に適用し、 件数と各箇所のスニペットを返す", async () => {
    const file = tempFile("a.rs", "fn a() {\n    1\n}\nfn b() {\n    2\n}\nconst X: i32 = 0;\nconst Y: i32 = 0;\n");
    const res = await fileEditTool.execute({
      file_path: file,
      edits: [
        { old_string: "    1\n", new_string: "    10\n" },
        { old_string: "fn b() {\n    2", new_string: "fn b() {\n    20" },
        { old_string: ": i32 = 0;", new_string: ": i64 = 0;", replace_all: true },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.output).toContain("applied 3 edit(s)");
    expect(res.output).toContain("edits[2] (3/3)");
    expect(fs.readFileSync(file, "utf-8")).toBe(
      "fn a() {\n    10\n}\nfn b() {\n    20\n}\nconst X: i64 = 0;\nconst Y: i64 = 0;\n",
    );
  });

  it("後ろの edits は前の edits を当てた後の内容で照合する", async () => {
    const file = tempFile("b.txt", "alpha\n");
    const res = await fileEditTool.execute({
      file_path: file,
      edits: [
        { old_string: "alpha", new_string: "beta" },
        { old_string: "beta", new_string: "gamma" },
      ],
    });
    expect(res.success).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe("gamma\n");
  });

  it("1 件でも当てはまらなければファイルを書き換えず、 何件目かと既存と同じ語 (not found) を返す", async () => {
    const original = "one\ntwo\n";
    const file = tempFile("c.txt", original);
    const res = await fileEditTool.execute({
      file_path: file,
      edits: [
        { old_string: "one", new_string: "ONE" },
        { old_string: "three", new_string: "THREE" },
      ],
    });
    expect(res.success).toBe(false);
    expect(res.error).toContain("edits[1]");
    expect(res.error).toContain("not found");
    expect(fs.readFileSync(file, "utf-8")).toBe(original);
  });

  it("複数一致は行番号つきで返し、 書き換えない", async () => {
    const original = "x = 1\nx = 1\n";
    const file = tempFile("d.txt", original);
    const res = await fileEditTool.execute({ file_path: file, edits: [{ old_string: "x = 1", new_string: "x = 2" }] });
    expect(res.success).toBe(false);
    expect(res.error).toContain("found 2 times");
    expect(res.output).toContain("match #2");
    expect(fs.readFileSync(file, "utf-8")).toBe(original);
  });

  it("CRLF のファイルは CRLF を保つ", async () => {
    const file = tempFile("e.txt", "a\r\nb\r\n");
    const res = await fileEditTool.execute({
      file_path: file,
      edits: [{ old_string: "a\nb", new_string: "A\nB" }],
    });
    expect(res.success).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe("A\r\nB\r\n");
  });

  it("old_string との同時指定・空配列・不正な要素を拒否する", async () => {
    const file = tempFile("f.txt", "z\n");
    const both = await fileEditTool.execute({
      file_path: file,
      old_string: "z",
      new_string: "y",
      edits: [{ old_string: "z", new_string: "y" }],
    });
    expect(both.success).toBe(false);
    expect(both.error).toContain("同時に指定できません");
    const empty = await fileEditTool.execute({ file_path: file, edits: [] });
    expect(empty.success).toBe(false);
    const bad = await fileEditTool.execute({ file_path: file, edits: [{ old_string: "z" }] });
    expect(bad.success).toBe(false);
    expect(bad.error).toContain("edits[0]");
    expect(fs.readFileSync(file, "utf-8")).toBe("z\n");
  });

  it("edits を見せる定義は名前が file_edit のままで、 対話用の定義は変えない", () => {
    expect(fileEditToolWithBatch.name).toBe("file_edit");
    expect(fileEditToolWithBatch.definition.function.name).toBe("file_edit");
    const batchParams = fileEditToolWithBatch.definition.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(batchParams.properties.edits).toBeDefined();
    expect(batchParams.required).toEqual(["file_path"]);
    const plainParams = fileEditTool.definition.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(plainParams.properties.edits).toBeUndefined();
    expect(plainParams.required).toEqual(["file_path", "old_string", "new_string"]);
    expect(fileEditToolWithBatch.execute).toBe(fileEditTool.execute);
  });
});
