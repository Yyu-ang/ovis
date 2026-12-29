package sh.ovis.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;
import org.junit.Test;

public class UpdateTrustTest {
    @Test
    public void onlyRelativePathsUnderTheBuildRoot() throws IOException {
        String root = "https://localhost:18481/android/";
        assertEquals(root + "web/v1.zip", UpdateTrust.resolve(root, "web/v1.zip").toString());
        for (String invalid : new String[] {"../file", "web/./file", "a//b", "//host/a", "https://host/a", "/a",
                "%2e%2e/a", "a?key=v", "a#b", "a\\b", ""}) {
            assertThrows(IOException.class, () -> UpdateTrust.resolve(root, invalid));
        }
        assertThrows(IOException.class, () -> UpdateTrust.resolve("http://localhost/", "a"));
        assertThrows(IOException.class, () -> UpdateTrust.resolve("https://secret@host/", "a"));
    }

    @Test
    public void validatesExactBytesAndPinnedPublicKey() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair key = generator.generateKeyPair();
        String pub = Base64.getEncoder().encodeToString(key.getPublic().getEncoded());
        String other = Base64.getEncoder().encodeToString(generator.generateKeyPair().getPublic().getEncoded());
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(key.getPrivate());
        byte[] bytes = "{}\n".getBytes(StandardCharsets.UTF_8);
        signer.update(bytes);
        String sig = Base64.getEncoder().encodeToString(signer.sign());
        UpdateTrust.verify(bytes, sig + "\n", pub);
        assertThrows(IOException.class, () -> UpdateTrust.verify(bytes, sig, other));
        assertThrows(IOException.class, () -> UpdateTrust.verify(bytes, "broken", pub));
        bytes[0] = 0;
        assertThrows(IOException.class, () -> UpdateTrust.verify(bytes, sig, pub));
    }
}
