import AVFoundation
import Foundation
import Vision

func readCheckpoints() throws {
    let image = FileHandle.standardInput.readDataToEndOfFile()
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    try VNImageRequestHandler(data: image).perform([request])
    let labels = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    let matches = CommandLine.arguments.dropFirst(2).map { labels.contains($0) }
    FileHandle.standardOutput.write(try JSONEncoder().encode(matches))
}

func decodeVideo() async throws {
    let file = URL(fileURLWithPath: CommandLine.arguments[2])
    let asset = AVURLAsset(url: file)
    let duration = try await asset.load(.duration)
    guard duration.seconds.isFinite, duration.seconds > 0 else {
        throw CocoaError(.fileReadCorruptFile)
    }
    let generator = AVAssetImageGenerator(asset: asset)
    let result = try await generator.image(at: .zero)
    guard result.image.width > 0 && result.image.height > 0 else {
        throw CocoaError(.fileReadCorruptFile)
    }
}

// ADB screenrecord's frames format sends a 20-byte little-endian header,
// followed by packed RGB. Encode directly to MP4 so the first complete
// frame is observable even if the emulator is displaying a still screen.
func recordAndroidFrames() async throws {
    let input = FileHandle.standardInput
    let badFrame = CocoaError(.fileReadCorruptFile)
    func read(_ length: Int) throws -> Data? {
        var result = Data()
        result.reserveCapacity(length)
        while result.count < length {
            guard let chunk = try input.read(upToCount: length - result.count),
                  !chunk.isEmpty else { return nil }
            result.append(chunk)
        }
        return result
    }
    func field(_ header: Data, _ offset: Int) -> Int {
        header.withUnsafeBytes {
            Int(UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self)))
        }
    }
    guard let header = try read(20) else { throw badFrame }
    let width = field(header, 4)
    let height = field(header, 8)
    guard width > 0, height > 0, width <= 4096, height <= 4096 else { throw badFrame }
    let imageBytes = width * height * 3
    func check(_ header: Data) throws {
        guard field(header, 0) == imageBytes + 16, field(header, 4) == width,
              field(header, 8) == height, field(header, 12) == width * 3,
              field(header, 16) == 3 else { throw badFrame }
    }

    let writer = try AVAssetWriter(
        outputURL: URL(fileURLWithPath: CommandLine.arguments[2]),
        fileType: .mp4
    )
    let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width,
        AVVideoHeightKey: height,
    ])
    video.expectsMediaDataInRealTime = true
    let pixels = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
    ])
    guard writer.canAdd(video) else { throw badFrame }
    writer.add(video)
    guard writer.startWriting() else { throw writer.error ?? badFrame }
    writer.startSession(atSourceTime: .zero)
    guard let pool = pixels.pixelBufferPool else { throw badFrame }

    let clock = ContinuousClock()
    var first: ContinuousClock.Instant?
    var lastTime = CMTime.invalid
    var lastBuffer: CVPixelBuffer?
    func append(_ buffer: CVPixelBuffer, at time: CMTime) throws {
        let deadline = clock.now.advanced(by: .seconds(2))
        while !video.isReadyForMoreMediaData && writer.status == .writing && clock.now < deadline {
            usleep(2_000)
        }
        guard video.isReadyForMoreMediaData, pixels.append(buffer, withPresentationTime: time) else {
            throw writer.error ?? badFrame
        }
    }

    var next: Data? = header
    while let frame = next {
        try check(frame)
        guard let packed = try read(imageBytes) else { break }
        let seen = clock.now
        var allocation: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &allocation) == kCVReturnSuccess,
              let buffer = allocation else { throw badFrame }
        CVPixelBufferLockBaseAddress(buffer, [])
        packed.withUnsafeBytes { data in
            let source = data.bindMemory(to: UInt8.self)
            let target = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
            let stride = CVPixelBufferGetBytesPerRow(buffer)
            for row in 0..<height {
                for column in 0..<width {
                    let src = (row * width + column) * 3
                    let dst = row * stride + column * 4
                    target[dst] = source[src + 2]
                    target[dst + 1] = source[src + 1]
                    target[dst + 2] = source[src]
                    target[dst + 3] = 255
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        let elapsed = first?.duration(to: seen).components
        var time = CMTime(value: (elapsed?.seconds ?? 0) * 1000 + (elapsed?.attoseconds ?? 0) / 1_000_000_000_000_000, timescale: 1000)
        if lastTime.isValid && time <= lastTime {
            time = lastTime + CMTime(value: 1, timescale: 1000)
        }
        try append(buffer, at: time)
        lastTime = time
        lastBuffer = buffer
        if first == nil {
            first = seen
            print("Recording started")
            fflush(stdout)
        }
        next = try read(20)
    }
    guard let first, let lastBuffer else { throw badFrame }
    let elapsed = first.duration(to: clock.now).components
    let stopTime = CMTime(value: elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000, timescale: 1000)
    try append(lastBuffer, at: max(stopTime, lastTime + CMTime(value: 20, timescale: 1000)))
    video.markAsFinished()
    await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error ?? badFrame }
}

do {
    switch CommandLine.arguments.dropFirst().first {
    case "ocr":
        try readCheckpoints()
    case "decode" where CommandLine.arguments.count == 3:
        try await decodeVideo()
    case "android-frames" where CommandLine.arguments.count == 3:
        try await recordAndroidFrames()
    default:
        throw CocoaError(.fileReadUnsupportedScheme)
    }
} catch {
    exit(1)
}
