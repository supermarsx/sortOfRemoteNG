/** @vitest-environment node */
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRdpImageData } from "../../src/components/rdp/rdpCanvas";
import { RdpFramePipeline } from "../../src/components/rdp/rdpFramePipeline";
import { RGBA_V2_MAGIC } from "../../src/components/rdp/rdpFrameProtocol";

class SyntheticImageData {
  readonly data: Uint8ClampedArray;
  constructor(bytes: number | Uint8ClampedArray, heightOrWidth: number) {
    this.data =
      typeof bytes === "number"
        ? new Uint8ClampedArray(bytes * heightOrWidth * 4)
        : bytes;
  }
}

function syntheticCanvas() {
  const sources: {
    bytes: Uint8ClampedArray;
    snapshot: number[];
    origin: number[];
  }[] = [];
  const ctx = {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    putImageData: vi.fn((image: ImageData, x: number, y: number) => {
      sources.push({
        bytes: image.data,
        snapshot: Array.from(image.data),
        origin: [x, y],
      });
    }),
  };
  return {
    ctx,
    sources,
    canvas: {
      width: 4,
      height: 2,
      getContext: (type: string) => (type === "2d" ? ctx : null),
    } as unknown as HTMLCanvasElement,
  };
}

function rgbaTile(
  id: number,
  flags: number,
  x: number,
  w: number,
  value: number,
) {
  const data = new ArrayBuffer(20 + w * 4);
  const bytes = new DataView(data);
  bytes.setUint32(0, RGBA_V2_MAGIC, true);
  bytes.setUint32(4, id, true);
  bytes.setUint16(8, flags, true);
  bytes.setUint16(12, x, true);
  bytes.setUint16(16, w, true);
  bytes.setUint16(18, 1, true);
  new Uint8ClampedArray(data, 20).fill(value);
  return data;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("RDP Canvas 2D RGBA presentation", () => {
  it("borrows a local byte window but copies shared, resizable and foreign surfaces", () => {
    vi.stubGlobal("ImageData", SyntheticImageData);
    const input = new Uint8ClampedArray(new ArrayBuffer(24), 4, 16);
    input.set([9, 8, 7, 255, 6, 5, 4, 255]);
    const image = createRdpImageData(input, 2, 1);
    expect(image.data.buffer).toBe(input.buffer);
    expect(image.data.byteOffset).toBe(4);
    expect(Array.from(image.data)).toEqual([9, 8, 7, 255, 6, 5, 4, 255]);

    for (const foreign of [
      new Uint8ClampedArray(new SharedArrayBuffer(8)),
      new Uint8ClampedArray(
        Reflect.construct(ArrayBuffer, [8, { maxByteLength: 16 }]),
      ),
      runInNewContext("new Uint8ClampedArray(8)") as Uint8ClampedArray,
    ]) {
      foreign.set(image.data);
      const copied = createRdpImageData(foreign, 2, 1);
      expect(Array.from(copied.data)).toEqual(Array.from(image.data));
      expect(copied.data.buffer).not.toBe(foreign.buffer);
    }
  });

  it("borrows pixels for Canvas 2D and magnifier without changing batch presentation or ACKs", async () => {
    const visible = syntheticCanvas();
    const offscreen = syntheticCanvas();
    const back = syntheticCanvas();
    const scratch = [offscreen, back];
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("ImageData", SyntheticImageData);
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("document", {
      createElement: () => (scratch.shift() ?? syntheticCanvas()).canvas,
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
      callbacks.push(cb),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    // FrameBuffer is created first, followed by three 1px feature probes and
    // then the Canvas2D backing surface. Keep their observations separate.
    scratch.splice(
      1,
      0,
      syntheticCanvas(),
      syntheticCanvas(),
      syntheticCanvas(),
    );
    const pipeline = new RdpFramePipeline({ scheduling: "vsync" });
    pipeline.attach(visible.canvas, 4, 2, "canvas2d");
    pipeline.setMagnifierActive(true);

    const begin = rgbaTile(7, 1, 0, 1, 0x31);
    const end = rgbaTile(7, 2, 1, 2, 0xf1);
    let consumed = 0;
    const first = pipeline.onFrame(begin).then(() => consumed++);
    await Promise.resolve();
    expect(consumed).toBe(0);
    callbacks.shift()?.(1);
    await first;
    expect(visible.ctx.drawImage).not.toHaveBeenCalled();
    const second = pipeline.onFrame(end).then(() => consumed++);
    await Promise.resolve();
    expect(consumed).toBe(1);
    callbacks.shift()?.(2);
    await second;
    expect(consumed).toBe(2);
    expect(visible.ctx.drawImage).toHaveBeenCalledTimes(1);

    for (const target of [back, offscreen]) {
      expect(target.sources).toHaveLength(2);
      expect(target.sources[0].bytes.buffer).toBe(begin);
      expect(target.sources[1].bytes.buffer).toBe(end);
      expect(
        target.sources.map(({ snapshot, origin }) => [snapshot, origin]),
      ).toEqual([
        [Array(4).fill(0x31), [0, 0]],
        [Array(8).fill(0xf1), [1, 0]],
      ]);
    }
    expect(pipeline.getFrameBuffer()?.hasPainted).toBe(true);
    pipeline.destroy();
  });
});
