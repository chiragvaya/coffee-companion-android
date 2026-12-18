package dev.coffeecompanion;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

import org.json.JSONObject;

/** Tiny WebSocket client: enough for GaggiMate's JSON messages. */
final class WsClient implements AutoCloseable {
    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
    private final SecureRandom rnd = new SecureRandom();

    WsClient(String host, int port, int timeoutMs) throws IOException {
        socket = new Socket();
        socket.connect(new InetSocketAddress(host, port), timeoutMs);
        socket.setSoTimeout(timeoutMs);
        in = socket.getInputStream();
        out = socket.getOutputStream();
        byte[] keyBytes = new byte[16];
        rnd.nextBytes(keyBytes);
        String key = android.util.Base64.encodeToString(keyBytes, android.util.Base64.NO_WRAP);
        String req = "GET /ws HTTP/1.1\r\nHost: " + host + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n";
        out.write(req.getBytes(StandardCharsets.US_ASCII));
        out.flush();
        // read the HTTP response headers byte by byte until \r\n\r\n
        StringBuilder head = new StringBuilder();
        while (head.length() < 4 || !head.substring(head.length() - 4).equals("\r\n\r\n")) {
            int b = in.read();
            if (b < 0) throw new IOException("WebSocket handshake failed");
            head.append((char) b);
            if (head.length() > 8192) throw new IOException("WebSocket handshake too long");
        }
        String first = head.toString().split("\r\n", 2)[0];
        if (!first.contains(" 101")) throw new IOException("WebSocket upgrade refused: " + first);
    }

    void send(String text) throws IOException {
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream f = new ByteArrayOutputStream();
        f.write(0x81);
        int n = data.length;
        if (n < 126) {
            f.write(0x80 | n);
        } else if (n < 65536) {
            f.write(0x80 | 126);
            f.write((n >> 8) & 0xFF);
            f.write(n & 0xFF);
        } else {
            f.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) f.write((int) (((long) n >> (8 * i)) & 0xFF));
        }
        byte[] mask = new byte[4];
        rnd.nextBytes(mask);
        f.write(mask);
        for (int i = 0; i < n; i++) f.write(data[i] ^ mask[i % 4]);
        out.write(f.toByteArray());
        out.flush();
    }

    private byte[] readFully(int n) throws IOException {
        byte[] buf = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(buf, off, n - off);
            if (r < 0) throw new IOException("Connection closed by machine");
            off += r;
        }
        return buf;
    }

    /** Next complete text message. */
    String recv() throws IOException {
        ByteArrayOutputStream msg = new ByteArrayOutputStream();
        while (true) {
            byte[] h = readFully(2);
            boolean fin = (h[0] & 0x80) != 0;
            int op = h[0] & 0x0F;
            long n = h[1] & 0x7F;
            if (n == 126) {
                byte[] e = readFully(2);
                n = ((e[0] & 0xFF) << 8) | (e[1] & 0xFF);
            } else if (n == 127) {
                byte[] e = readFully(8);
                n = 0;
                for (byte b : e) n = (n << 8) | (b & 0xFF);
            }
            byte[] mask = (h[1] & 0x80) != 0 ? readFully(4) : null;
            byte[] payload = readFully((int) n);
            if (mask != null) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            if (op == 0x8) throw new IOException("Machine closed the connection");
            if (op == 0x9) { // ping -> pong
                ByteArrayOutputStream p = new ByteArrayOutputStream();
                p.write(0x8A);
                p.write(0x80 | payload.length);
                p.write(new byte[4]);
                p.write(payload);
                out.write(p.toByteArray());
                out.flush();
                continue;
            }
            if (op == 0x1 || op == 0x0) {
                msg.write(payload);
                if (fin) return new String(msg.toByteArray(), StandardCharsets.UTF_8);
            }
        }
    }

    /**
     * Send message (may be empty) and wait for a reply of type responseTp
     * whose rid matches (or has none). Returns the raw JSON text.
     */
    static String request(String host, int port, String message, String responseTp, String rid, int timeoutMs)
            throws Exception {
        try (WsClient ws = new WsClient(host, port, timeoutMs)) {
            if (message != null && !message.isEmpty()) ws.send(message);
            long end = System.currentTimeMillis() + timeoutMs;
            while (System.currentTimeMillis() < end) {
                String raw = ws.recv();
                JSONObject d;
                try {
                    d = new JSONObject(raw);
                } catch (Exception e) {
                    continue;
                }
                if (!responseTp.equals(d.optString("tp"))) continue;
                String got = d.optString("rid", "");
                if (rid == null || rid.isEmpty() || got.isEmpty() || rid.equals(got)) return raw;
            }
            throw new IOException("No reply from machine");
        }
    }

    @Override
    public void close() {
        try {
            out.write(new byte[]{(byte) 0x88, (byte) 0x80, 0, 0, 0, 0});
            out.flush();
        } catch (IOException ignored) {
        }
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }
}
