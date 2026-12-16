import { legacyAccess } from "../crypto/info_access.js";
import { SecureContext, createSecureContext } from "./context.js";

export function translatePeerCertificate(cert) {
    if (!cert) return null;
    const issuer = cert.issuerCertificate;
    if (issuer != null && issuer !== cert)
        cert.issuerCertificate = translatePeerCertificate(issuer);
    if (typeof cert.infoAccess === "string") cert.infoAccess = legacyAccess(cert.infoAccess);
    return cert;
}

export default { SecureContext, createSecureContext, translatePeerCertificate };
