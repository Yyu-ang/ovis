package sh.ovis.app;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

/** Fixed private Beta distribution root. Neither a page nor a manifest may supply another origin. */
final class UpdateTrust {
    private UpdateTrust() {}

    static boolean enabled() {
        return "preview".equals(BuildConfig.BUILD_TYPE) && !BuildConfig.OVIS_UPDATE_PUBLIC_KEY.isEmpty();
    }

    static void verify(byte[] data, String signatureBase64) throws IOException {
        if (!enabled()) throw new IOException("Private updates disabled");
        verify(data, signatureBase64, BuildConfig.OVIS_UPDATE_PUBLIC_KEY);
    }

    /** Signature covers the exact bytes, including the final newline. */
    static void verify(byte[] data, String signatureBase64, String publicKeyBase64) throws IOException {
        try {
            Signature verifier = Signature.getInstance("SHA256withECDSA");
            verifier.initVerify(KeyFactory.getInstance("EC").generatePublic(
                new X509EncodedKeySpec(Base64.getDecoder().decode(publicKeyBase64))));
            verifier.update(data);
            if (!verifier.verify(Base64.getDecoder().decode(signatureBase64.trim()))) throw new IOException("Bad update signature");
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            throw new IOException("Invalid update signature", e);
        }
    }

    static URL resolve(String base, String relative) throws IOException {
        URL url = new URL(base);
        if (!"https".equals(url.getProtocol()) || url.getHost().isEmpty() || url.getUserInfo() != null
                || url.getQuery() != null || url.getRef() != null || !base.endsWith("/")) throw new IOException("Invalid update root");
        for (String segment : relative.split("/", -1)) {
            if (!segment.matches("[a-zA-Z0-9._-]+") || segment.equals(".") || segment.equals("..")) {
                throw new IOException("Invalid update path");
            }
        }
        return new URL(base + relative);
    }

    // Only for the loopback AVD test. This connection alone trusts the fixture certificate.
    // Keep hostname verification and system trust everywhere else unchanged.
    private static void localTestTrust(HttpsURLConnection connection, String encoded) throws IOException {
        if (!"localhost".equals(connection.getURL().getHost())) throw new IOException("Expected localhost test source");
        try {
            X509Certificate certificate = (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(Base64.getDecoder().decode(encoded)));
            certificate.checkValidity();
            KeyStore anchors = KeyStore.getInstance(KeyStore.getDefaultType());
            anchors.load(null, null);
            anchors.setCertificateEntry("localhost", certificate);
            TrustManagerFactory trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            trust.init(anchors);
            SSLContext tls = SSLContext.getInstance("TLS");
            tls.init(null, trust.getTrustManagers(), null);
            connection.setSSLSocketFactory(tls.getSocketFactory());
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            throw new IOException("Invalid test certificate", e);
        }
    }

    static HttpsURLConnection open(String relative) throws IOException {
        if (!enabled()) throw new IOException("Private updates disabled");
        HttpsURLConnection connection = (HttpsURLConnection) resolve(BuildConfig.PREVIEW_FEED, relative).openConnection();
        try {
            if (!BuildConfig.OVIS_UPDATE_TEST_CA.isEmpty()) localTestTrust(connection, BuildConfig.OVIS_UPDATE_TEST_CA);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(20_000);
            connection.setReadTimeout(20_000);
            connection.setUseCaches(false);
            int status = connection.getResponseCode();
            if (status != 200) throw new IOException("Update source answered " + status);
            return connection;
        } catch (IOException | RuntimeException e) {
            connection.disconnect();
            throw e;
        }
    }

    static byte[] fetch(String relative, int maxBytes) throws IOException {
        HttpsURLConnection connection = open(relative);
        try (InputStream in = connection.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int n; (n = in.read(buffer)) != -1; ) {
                if (n > maxBytes - out.size()) throw new IOException("Update file too large");
                out.write(buffer, 0, n);
            }
            return out.toByteArray();
        } finally {
            connection.disconnect();
        }
    }
}
