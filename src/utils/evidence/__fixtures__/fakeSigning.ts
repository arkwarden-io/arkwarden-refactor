import type { SigningParts } from "#app/utils/evidence/signedEvidence";

const fakeCertificate = `-----BEGIN CERTIFICATE-----\n${Buffer.from("leaf-certificate").toString("base64")}\n-----END CERTIFICATE-----\n`;

/** Fulcio and Rekor replaced by local fakes: the real bundle builder runs over them. */
export const fakeParts: SigningParts = {
  signer: {
    sign: async () => ({
      signature: Buffer.from("signature-bytes"),
      key: { $case: "x509Certificate", certificate: fakeCertificate },
    }),
  },
  witnesses: [
    {
      testify: async () => ({
        tlogEntries: [
          {
            logIndex: "42",
            logId: { keyId: Buffer.from("log") },
            kindVersion: { kind: "hashedrekord", version: "0.0.1" },
            integratedTime: "1700000000",
            inclusionPromise: { signedEntryTimestamp: Buffer.from("set") },
            inclusionProof: {
              logIndex: "41",
              rootHash: Buffer.from("root-hash"),
              treeSize: "100",
              hashes: [Buffer.from("sibling-hash")],
              checkpoint: {
                envelope: "rekor.sigstore.dev - 1\n100\nroot\n\n- rekor.sigstore.dev sig\n",
              },
            },
            canonicalizedBody: Buffer.from("{}"),
          },
        ],
      }),
    },
  ],
};
