/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, it, expect, vi } from "vitest";
import {
  isUnsupportedExecServerError,
  wrapExecServer,
  EXEC_SERVER_UNSUPPORTED_MESSAGE,
} from "../../src/remote/execServerErrors";
import type { ExecServer } from "../../src/remote/execServerBridge";

describe("isUnsupportedExecServerError", () => {
  it("matches the SageMaker-style rejection", () => {
    expect(
      isUnsupportedExecServerError(
        new Error("Remote SSH's exec server does not implement tcpConnect"),
      ),
    ).toBe(true);
  });

  it("matches other unsupported phrasings", () => {
    expect(isUnsupportedExecServerError(new Error("not implemented"))).toBe(true);
    expect(isUnsupportedExecServerError(new Error("unsupported operation"))).toBe(
      true,
    );
    expect(isUnsupportedExecServerError(new Error("not supported"))).toBe(true);
  });

  it("does not match unrelated errors or OS ENOTSUP/EOPNOTSUPP", () => {
    expect(isUnsupportedExecServerError(new Error("ENOENT: no such file"))).toBe(
      false,
    );
    expect(isUnsupportedExecServerError(new Error("permission denied"))).toBe(
      false,
    );
    expect(
      isUnsupportedExecServerError(
        new Error("ENOTSUP: operation not supported on socket"),
      ),
    ).toBe(false);
    expect(
      isUnsupportedExecServerError(new Error("EOPNOTSUPP: operation not supported")),
    ).toBe(false);
    expect(isUnsupportedExecServerError("plain string")).toBe(false);
  });
});

describe("wrapExecServer", () => {
  it("translates an unsupported tcpConnect rejection", async () => {
    const es = {
      tcpConnect: vi.fn().mockRejectedValue(
        new Error("Remote SSH's exec server does not implement tcpConnect"),
      ),
    } as unknown as ExecServer;
    const wrapped = wrapExecServer(es);
    await expect(wrapped.tcpConnect("127.0.0.1", 1234)).rejects.toThrow(
      EXEC_SERVER_UNSUPPORTED_MESSAGE,
    );
  });

  it("translates an unsupported fs.write rejection", async () => {
    const es = {
      tcpConnect: vi.fn(),
      fs: {
        write: vi
          .fn()
          .mockRejectedValue(
            new Error("Remote SSH's exec server does not implement fs.write"),
          ),
      },
    } as unknown as ExecServer;
    const wrapped = wrapExecServer(es);
    await expect(wrapped.fs!.write("/tmp/x")).rejects.toThrow(
      EXEC_SERVER_UNSUPPORTED_MESSAGE,
    );
  });

  it("passes through non-unsupported errors unchanged", async () => {
    const es = {
      tcpConnect: vi.fn().mockRejectedValue(new Error("connection refused")),
    } as unknown as ExecServer;
    const wrapped = wrapExecServer(es);
    await expect(wrapped.tcpConnect("127.0.0.1", 1234)).rejects.toThrow(
      "connection refused",
    );
  });

  it("delegates successful calls and returns the result", async () => {
    const result = { stream: {}, done: Promise.resolve() };
    const es = {
      tcpConnect: vi.fn().mockResolvedValue(result),
      spawn: vi.fn().mockResolvedValue({ onExit: Promise.resolve({ status: 0 }) }),
      env: vi.fn().mockResolvedValue({ HOME: "/home/u" }),
      fs: {
        stat: vi.fn().mockResolvedValue({ type: 1, size: 0, mtime: 0, ctime: 0 }),
      },
    } as unknown as ExecServer;
    const wrapped = wrapExecServer(es);
    await expect(wrapped.tcpConnect("127.0.0.1", 1234)).resolves.toBe(result);
    await expect(wrapped.spawn!("ls", [])).resolves.toEqual({
      onExit: expect.any(Promise),
    });
    await expect(wrapped.env!()).resolves.toEqual({ HOME: "/home/u" });
    await expect(wrapped.fs!.stat("/x")).resolves.toEqual({
      type: 1,
      size: 0,
      mtime: 0,
      ctime: 0,
    });
  });

  it("omits optional members the original server lacks", () => {
    const es = { tcpConnect: vi.fn() } as unknown as ExecServer;
    const wrapped = wrapExecServer(es);
    expect(wrapped.spawn).toBeUndefined();
    expect(wrapped.env).toBeUndefined();
    expect(wrapped.fs).toBeUndefined();
  });
});
