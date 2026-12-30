// Standalone Media Foundation Source Reader and Sink Writer probe.
#include <windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <wrl/client.h>

#include <chrono>
#include <cstdio>
#include <cwchar>
#include <stdexcept>
#include <string>

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

void check(HRESULT result, const char *operation) {
    if (FAILED(result)) {
        std::fprintf(stderr, "%s: HRESULT 0x%08lx\n", operation, static_cast<unsigned long>(result));
        throw std::runtime_error(operation);
    }
}

class MediaFoundation {
public:
    MediaFoundation() {
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
        const HRESULT result = MFStartup(MF_VERSION);
        if (FAILED(result)) {
            CoUninitialize();
            check(result, "MFStartup");
        }
    }

    ~MediaFoundation() {
        MFShutdown();
        CoUninitialize();
    }

    MediaFoundation(const MediaFoundation &) = delete;
    MediaFoundation &operator=(const MediaFoundation &) = delete;
};

struct Stream {
    DWORD source;
    bool video;
    DWORD sink = 0;
    bool done = false;
    unsigned samples = 0;
    bool initial_type_change = false;
    LONGLONG first = 0;
    LONGLONG last = 0;
};

ComPtr<IMFMediaType> negotiate(IMFSourceReader *reader, Stream &stream, const GUID &subtype) {
    ComPtr<IMFMediaType> requested;
    check(MFCreateMediaType(&requested), "MFCreateMediaType");
    check(requested->SetGUID(MF_MT_MAJOR_TYPE, stream.video ? MFMediaType_Video : MFMediaType_Audio),
          "Set major type");
    check(requested->SetGUID(MF_MT_SUBTYPE, subtype), "Set PCM/NV12");
    check(reader->SetCurrentMediaType(stream.source, nullptr, requested.Get()), "Negotiate PCM/NV12");
    check(reader->SetStreamSelection(stream.source, TRUE), "Select stream");
    ComPtr<IMFMediaType> current;
    check(reader->GetCurrentMediaType(stream.source, &current), "Get decoded type");
    return current;
}

void set_output(IMFSinkWriter *writer, Stream &stream, IMFMediaType *raw, UINT32 bitrate) {
    ComPtr<IMFMediaType> output;
    check(MFCreateMediaType(&output), "MFCreateMediaType");
    check(output->SetGUID(MF_MT_MAJOR_TYPE, stream.video ? MFMediaType_Video : MFMediaType_Audio),
          "Set output major type");
    check(output->SetGUID(MF_MT_SUBTYPE, stream.video ? MFVideoFormat_H264 : MFAudioFormat_AAC),
          "Set H.264/AAC");
    if (stream.video) {
        for (const GUID *key : {&MF_MT_FRAME_SIZE, &MF_MT_FRAME_RATE, &MF_MT_PIXEL_ASPECT_RATIO}) {
            UINT64 value = 0;
            check(raw->GetUINT64(*key, &value), "Read video format attribute");
            check(output->SetUINT64(*key, value), "Set video format attribute");
        }
        check(output->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive), "Set progressive");
        check(output->SetUINT32(MF_MT_AVG_BITRATE, bitrate), "Set H.264 bitrate");
    } else {
        for (const GUID *key : {&MF_MT_AUDIO_NUM_CHANNELS, &MF_MT_AUDIO_SAMPLES_PER_SECOND}) {
            UINT32 value = 0;
            check(raw->GetUINT32(*key, &value), "Read audio format attribute");
            check(output->SetUINT32(*key, value), "Set audio format attribute");
        }
        check(output->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16), "Set AAC sample bits");
        check(output->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24000), "Set AAC bitrate");
        check(output->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0), "Set AAC raw payload");
    }
    check(writer->AddStream(output.Get(), &stream.sink), "Add output stream");
    check(writer->SetInputMediaType(stream.sink, raw, nullptr), "Negotiate writer input");
}

DWORD find_stream(IMFSourceReader *reader, const GUID &major_type) {
    for (DWORD index = 0;; ++index) {
        ComPtr<IMFMediaType> type;
        const HRESULT result = reader->GetNativeMediaType(index, 0, &type);
        if (result == MF_E_INVALIDSTREAMNUMBER) {
            throw std::runtime_error("Expected stream is absent");
        }
        check(result, "Enumerate source streams");
        GUID major;
        check(type->GetGUID(MF_MT_MAJOR_TYPE, &major), "Read native stream type");
        if (major == major_type) return index;
    }
}

void run(const wchar_t *input, bool has_video, const wchar_t *output, UINT32 bitrate) {
    MediaFoundation media;
    const auto start = Clock::now();
    ComPtr<IMFAttributes> reader_options;
    check(MFCreateAttributes(&reader_options, 2), "Create reader attributes");
    check(reader_options->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, FALSE),
          "Disable reader hardware transforms");
    check(reader_options->SetUINT32(MF_SOURCE_READER_DISABLE_DXVA, TRUE), "Disable DXVA");
    ComPtr<IMFSourceReader> reader;
    check(MFCreateSourceReaderFromURL(input, reader_options.Get(), &reader), "Open media source");
    check(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE), "Deselect streams");

    Stream video{0, true, 0, !has_video};
    Stream audio{find_stream(reader.Get(), MFMediaType_Audio), false};
    ComPtr<IMFMediaType> video_type;
    if (has_video) {
        video.source = find_stream(reader.Get(), MFMediaType_Video);
        video_type = negotiate(reader.Get(), video, MFVideoFormat_NV12);
        UINT32 rotation = 0;
        const HRESULT rotation_result = video_type->GetUINT32(MF_MT_VIDEO_ROTATION, &rotation);
        std::printf("rotation_attribute=%s rotation=%u\n", SUCCEEDED(rotation_result) ? "present" : "absent", rotation);
    }
    const auto audio_type = negotiate(reader.Get(), audio, MFAudioFormat_PCM);

    ComPtr<IMFSinkWriter> writer;
    if (output) {
        ComPtr<IMFAttributes> options;
        check(MFCreateAttributes(&options, 3), "Create writer attributes");
        check(options->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, FALSE),
              "Disable writer hardware transforms");
        check(options->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE), "Disable writer throttling");
        check(options->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4), "Set MP4 container");
        ComPtr<IMFByteStream> file;
        check(MFCreateFile(MF_ACCESSMODE_READWRITE, MF_OPENMODE_FAIL_IF_NOT_EXIST, MF_FILEFLAGS_NONE, output, &file),
              "Open output byte stream");
        QWORD length = 0;
        check(file->GetLength(&length), "Read staging file length");
        if (length != 0) throw std::runtime_error("Staging file must be empty");
        check(MFCreateSinkWriterFromURL(nullptr, file.Get(), options.Get(), &writer), "Open MP4 sink");
        set_output(writer.Get(), video, video_type.Get(), bitrate);
        set_output(writer.Get(), audio, audio_type.Get(), bitrate);
        check(writer->BeginWriting(), "Begin MP4");
        std::puts("sink_started=1");
    }

    while (!video.done || !audio.done) {
        DWORD index = 0;
        DWORD flags = 0;
        LONGLONG timestamp = 0;
        ComPtr<IMFSample> sample;
        Stream &stream = video.done || (!audio.done && audio.last < video.last) ? audio : video;
        check(reader->ReadSample(stream.source, 0, &index, &flags, &timestamp, &sample),
              "Read decoded sample");
        if (flags & MF_SOURCE_READERF_ERROR) throw std::runtime_error("Source Reader error flag");
        if (flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) {
            if (stream.samples || stream.initial_type_change) {
                throw std::runtime_error("Unexpected type change after initial output negotiation");
            }
            stream.initial_type_change = true;
        }
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
            if (writer) check(writer->NotifyEndOfSegment(stream.sink), "Notify writer end of segment");
            stream.done = true;
            continue;
        }
        if (!sample) continue;
        if (stream.samples && timestamp < stream.last) {
            throw std::runtime_error("Regressed decoded timestamp");
        }
        if (!stream.samples) stream.first = timestamp;
        stream.last = timestamp;
        ++stream.samples;
        if (stream.video) std::printf("video_pts_100ns=%lld\n", timestamp);
        if (writer) check(writer->WriteSample(stream.sink, sample.Get()), "Write decoded sample");
    }
    if (writer) {
        std::puts("sink_finalizing=1");
        check(writer->Finalize(), "Finalize MP4");
    }
    if (!audio.samples || (has_video && !video.samples)) {
        throw std::runtime_error("No decoded samples on a required stream");
    }
    std::printf("video_frames=%u audio_samples=%u audio_first_100ns=%lld audio_last_100ns=%lld elapsed_ms=%lld\n",
                video.samples, audio.samples, audio.first, audio.last,
                static_cast<long long>(
                    std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - start).count()));
}

int wmain(int argc, wchar_t **argv) {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    if ((argc != 3 && argc != 5) ||
        (std::wcscmp(argv[1], L"av") != 0 && std::wcscmp(argv[1], L"wav") != 0) ||
        (argc == 5 && std::wcscmp(argv[1], L"av") != 0)) {
        std::fprintf(stderr, "Usage: media-foundation av input.mp4 [empty-staging.mp4 bitrate] | wav input.wav\n");
        return 2;
    }
    try {
        run(argv[2], std::wcscmp(argv[1], L"av") == 0, argc == 5 ? argv[3] : nullptr,
            argc == 5 ? std::stoul(argv[4]) : 0);
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
