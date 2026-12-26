// Packs the phone's page for updating in place, and signs it with the app's own key, which the phone checks (Hot.kt).
//   java scripts/WebBundle.java <page folder> <zip to write> <versionCode> <shell>
// The keystore is named by LOOM_ANDROID_KEYSTORE, and the paths are given relative: on Windows the launcher garbles
// arguments outside the system code page, such as a Chinese user folder.
// Prints the "web" entry of android-update.json.

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Base64;
import java.util.HexFormat;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public class WebBundle {
    public static void main(String[] args) throws Exception {
        File keystore = new File(System.getenv("LOOM_ANDROID_KEYSTORE")), page = new File(args[0]), zip = new File(args[1]);
        String code = args[2], shell = args[3];
        char[] password = "android".toCharArray();
        KeyStore store = KeyStore.getInstance(keystore, password);
        PrivateKey key = (PrivateKey) store.getKey("androiddebugkey", password);

        try (var out = new ZipOutputStream(new FileOutputStream(zip)); var files = Files.walk(page.toPath())) {
            for (var file : files.filter(Files::isRegularFile).sorted().toList()) {
                out.putNextEntry(new ZipEntry(page.toPath().relativize(file).toString().replace('\\', '/')));
                Files.copy(file, out);
                out.closeEntry();
            }
        }
        byte[] bytes = Files.readAllBytes(zip.toPath());
        String sha256 = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        Signature signer = Signature.getInstance(key.getAlgorithm().equals("EC") ? "SHA256withECDSA" : "SHA256withRSA");
        signer.initSign(key);
        signer.update(("loom-web\n" + code + "\n" + shell + "\n" + sha256).getBytes(StandardCharsets.UTF_8));
        System.out.printf("{\"name\":\"%s\",\"sha256\":\"%s\",\"size\":%d,\"shell\":\"%s\",\"signature\":\"%s\"}%n",
                zip.getName(), sha256, bytes.length, shell, Base64.getEncoder().encodeToString(signer.sign()));
    }
}
