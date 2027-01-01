// vision-ocr: on-device text recognition (Apple Vision) for @quayline/doc-reader's "vision" OCR engine.
//
// One process per read. It reads ONE grayscale frame from stdin, writes ONE JSON object to stdout and exits.
// The image never touches the disk, and the helper prints nothing else: no logging, no stderr, no
// arguments other than --self-test. It is built by src/engines/vision.ts (swiftc -O) and always launched
// under a sandbox-exec profile that denies network and file writes (see that file).
//
// Frame (stdin): "ALVG" | u32le width | u32le height | u32le watchdog ms | width*height bytes (8-bit gray,
//                row-major, top row first)
// Result (stdout): {"lines":[{"t":text,"c":confidence 0...1,"q":[x,y tl, x,y tr, x,y br, x,y bl]}]}
//                quad corners in INPUT pixel coordinates, y pointing down. Observations come in Vision's order;
//                the TypeScript side sorts them into reading order.
// Failure: exit status only (2 bad frame, 3 image, 4 Vision error, 5 watchdog, 6 parent gone), stdout empty.
//
// Recognition: VNRecognizeTextRequest revision 3, level accurate, en-US only, automatic language detection
// off, language correction OFF, no custom words; only the top candidate is used. No character correction.
// Narrow images are upscaled to ~1500 px wide first (measured: it roughly halves the f->1 misreads on hex).
import CoreGraphics
import CoreText
import Darwin
import Dispatch
import Foundation
import Vision

let TARGET_WIDTH = 1500.0   // upscale narrower images to about this width (measured on the doc-reader fixtures)
let MAX_UPSCALE = 4.0
let MAX_WORK_PIXELS = 12_000_000.0  // never upscale beyond this many pixels
let MAX_INPUT_PIXELS = 40_000_000
let MAX_SIDE = 30_000

signal(SIGPIPE, SIG_IGN)

// Backstops so a helper can never outlive its purpose: a watchdog (the host also kills it at the deadline) and
// an exit when the parent process goes away (e.g. the host crashed while the helper was busy).
var watchdog: DispatchSourceTimer?
func arm(_ ms: Int) {
  watchdog?.cancel()
  let t = DispatchSource.makeTimerSource(queue: .global())
  t.schedule(deadline: .now() + .milliseconds(max(1, ms)))
  t.setEventHandler { _exit(5) }
  t.resume()
  watchdog = t
}
let parent = getppid()
if parent <= 1 { _exit(6) }
let parentWatch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
parentWatch.setEventHandler { _exit(6) }
parentWatch.resume()
arm(60_000)

struct Line: Encodable { let t: String; let c: Float; let q: [Double] }
struct Result: Encodable { let lines: [Line] }

func readExact(_ p: UnsafeMutableRawPointer, _ n: Int) -> Bool {
  var got = 0
  while got < n {
    let r = read(0, p + got, n - got)
    if r < 0 && errno == EINTR { continue }
    if r <= 0 { return false }
    got += r
  }
  return true
}

func writeAll(_ d: Data) {
  d.withUnsafeBytes { (b: UnsafeRawBufferPointer) in
    var off = 0
    while off < b.count {
      let r = write(1, b.baseAddress! + off, b.count - off)
      if r < 0 && errno == EINTR { continue }
      if r <= 0 { return }
      off += r
    }
  }
}

func wipe(_ p: UnsafeMutableRawPointer?, _ n: Int) {
  if let p = p, n > 0 { _ = memset_s(p, n, 0, n) }
}

/// Recognise text in `w`x`h` gray pixels at `base`. Returns nil on a Vision error.
func recognize(_ base: UnsafeMutableRawPointer, _ w: Int, _ h: Int) -> [Line]? {
  let gray = CGColorSpaceCreateDeviceGray()
  guard let provider = CGDataProvider(dataInfo: nil, data: base, size: w * h, releaseData: { _, _, _ in }),
        let src = CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: w, space: gray,
                          bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue), provider: provider,
                          decode: nil, shouldInterpolate: false, intent: .defaultIntent) else { return nil }
  var k = min(MAX_UPSCALE, max(1.0, TARGET_WIDTH / Double(w)))
  k = min(k, max(1.0, (MAX_WORK_PIXELS / Double(w * h)).squareRoot()))
  var ctx: CGContext?
  var image = src
  if k > 1.01 {
    let W = Int((Double(w) * k).rounded()), H = Int((Double(h) * k).rounded())
    guard let c = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W, space: gray,
                            bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
    c.interpolationQuality = .high
    c.draw(src, in: CGRect(x: 0, y: 0, width: W, height: H))
    guard let up = c.makeImage() else { wipe(c.data, c.bytesPerRow * c.height); return nil }
    ctx = c
    image = up
  }
  defer { if let c = ctx { wipe(c.data, c.bytesPerRow * c.height) } }

  var out: [Line]? = nil
  autoreleasepool {
    let req = VNRecognizeTextRequest()
    req.revision = VNRecognizeTextRequestRevision3
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["en-US"]
    req.automaticallyDetectsLanguage = false
    req.usesLanguageCorrection = false
    req.customWords = []
    req.minimumTextHeight = 0
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do { try handler.perform([req]) } catch { return }
    // Normalised Vision coordinates (origin bottom-left) -> input pixels (origin top-left).
    let fw = Double(w), fh = Double(h)
    func px(_ p: CGPoint) -> [Double] { [Double(p.x) * fw, (1 - Double(p.y)) * fh] }
    out = (req.results ?? []).compactMap { o in
      guard let c = o.topCandidates(1).first else { return nil }
      return Line(t: c.string, c: c.confidence, q: px(o.topLeft) + px(o.topRight) + px(o.bottomRight) + px(o.bottomLeft))
    }
  }
  return out
}

func emit(_ lines: [Line]) {
  guard var d = try? JSONEncoder().encode(Result(lines: lines)) else { _exit(4) }
  writeAll(d)
  d.resetBytes(in: 0..<d.count)
}

// --self-test: recognise a fixed line drawn here (no document involved). Lets the host check that Vision works
// under the sandbox profile on this machine before it trusts an empty result.
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--self-test" {
  let W = 640, H = 64
  guard let c = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W,
                          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
        let base = c.data else { _exit(3) }
  c.setFillColor(gray: 1, alpha: 1)
  c.fill(CGRect(x: 0, y: 0, width: W, height: H))
  c.setFillColor(gray: 0, alpha: 1)
  let font = CTFontCreateWithName("Helvetica" as CFString, 28, nil)
  let s = NSAttributedString(string: "Self test 0x1F2E3D 4567", attributes: [
    NSAttributedString.Key(kCTFontAttributeName as String): font,
    NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true,
  ])
  c.textPosition = CGPoint(x: 16, y: 20)
  CTLineDraw(CTLineCreateWithAttributedString(s), c)
  guard let lines = recognize(base, W, H) else { _exit(4) }
  emit(lines)
  _exit(0)
}
if CommandLine.arguments.count != 1 { _exit(2) }

var header = [UInt8](repeating: 0, count: 16)
guard header.withUnsafeMutableBytes({ readExact($0.baseAddress!, 16) }) else { _exit(2) }
func u32(_ o: Int) -> Int { Int(header[o]) | Int(header[o + 1]) << 8 | Int(header[o + 2]) << 16 | Int(header[o + 3]) << 24 }
guard header[0] == 0x41, header[1] == 0x4c, header[2] == 0x56, header[3] == 0x47 else { _exit(2) } // "ALVG"
let width = u32(4), height = u32(8), budget = u32(12)
guard width > 0, height > 0, width <= MAX_SIDE, height <= MAX_SIDE, width * height <= MAX_INPUT_PIXELS,
      budget > 0 else { _exit(2) }
arm(min(budget + 1_000, 600_000))

let n = width * height
guard let pixels = malloc(n) else { _exit(3) }
guard readExact(pixels, n) else { wipe(pixels, n); _exit(2) }
let lines = recognize(pixels, width, height)
wipe(pixels, n)
free(pixels)
guard let lines = lines else { _exit(4) }
emit(lines)
_exit(0)
