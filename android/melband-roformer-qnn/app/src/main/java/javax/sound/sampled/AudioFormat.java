/*
 * Minimal javax.sound.sampled.AudioFormat replacement for Android.
 *
 * The pure-Java LAME encoder (jump3r) only uses AudioFormat as a value object.
 * Android does not ship javax.sound.sampled, so this file provides just enough
 * of the public API for that library.  It is NOT a general audio API.
 */
package javax.sound.sampled;

import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

public class AudioFormat {

    public static class Encoding {
        public static final Encoding PCM_SIGNED = new Encoding("PCM_SIGNED");
        public static final Encoding PCM_UNSIGNED = new Encoding("PCM_UNSIGNED");
        public static final Encoding PCM_FLOAT = new Encoding("PCM_FLOAT");

        private final String name;

        public Encoding(String name) {
            if (name == null) throw new IllegalArgumentException("name is null");
            this.name = name;
        }

        public final String toString() {
            return name;
        }

        public final boolean equals(Object other) {
            return other instanceof Encoding && name.equals(((Encoding) other).name);
        }

        public final int hashCode() {
            return name.hashCode();
        }
    }

    private final Encoding encoding;
    private final float sampleRate;
    private final int sampleSizeInBits;
    private final int channels;
    private final int frameSize;
    private final float frameRate;
    private final boolean bigEndian;
    private final Map<String, Object> properties;

    public AudioFormat(Encoding encoding, float sampleRate, int sampleSizeInBits,
                       int channels, int frameSize, float frameRate, boolean bigEndian,
                       Map<String, Object> properties) {
        this.encoding = encoding;
        this.sampleRate = sampleRate;
        this.sampleSizeInBits = sampleSizeInBits;
        this.channels = channels;
        this.frameSize = frameSize;
        this.frameRate = frameRate;
        this.bigEndian = bigEndian;
        this.properties = properties == null
                ? Collections.<String, Object>emptyMap()
                : new HashMap<String, Object>(properties);
    }

    public AudioFormat(Encoding encoding, float sampleRate, int sampleSizeInBits,
                       int channels, int frameSize, float frameRate, boolean bigEndian) {
        this(encoding, sampleRate, sampleSizeInBits, channels, frameSize, frameRate, bigEndian, null);
    }

    public AudioFormat(float sampleRate, int sampleSizeInBits, int channels,
                       boolean signed, boolean bigEndian) {
        this(signed ? Encoding.PCM_SIGNED : Encoding.PCM_UNSIGNED,
                sampleRate, sampleSizeInBits, channels,
                channels * sampleSizeInBits / 8,
                sampleRate, bigEndian, null);
    }

    public Encoding getEncoding() { return encoding; }
    public float getSampleRate() { return sampleRate; }
    public int getSampleSizeInBits() { return sampleSizeInBits; }
    public int getChannels() { return channels; }
    public int getFrameSize() { return frameSize; }
    public float getFrameRate() { return frameRate; }
    public boolean isBigEndian() { return bigEndian; }
    public Map<String, Object> properties() { return Collections.unmodifiableMap(properties); }

    public boolean matches(AudioFormat format) {
        return format != null
                && encoding.equals(format.encoding)
                && sampleRate == format.sampleRate
                && sampleSizeInBits == format.sampleSizeInBits
                && channels == format.channels
                && bigEndian == format.bigEndian;
    }

    public String toString() {
        return "AudioFormat " + encoding + " " + sampleRate + " Hz, " + sampleSizeInBits
                + " bit, " + (channels == 1 ? "mono" : channels == 2 ? "stereo" : channels + " channels")
                + (bigEndian ? ", big-endian" : ", little-endian");
    }
}
