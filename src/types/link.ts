/** A link-mode Child's saved tunnel: the local port its link reaches the Home through. */
export interface OcxLinkTransportConfig {
  tunnelPort: number;
  linkId: string;
}

/** Home-side Remote Link settings. */
export interface OcxLinkHomeConfig {
  /**
   * Whether this Home tells its Children it accepts per-body zstd request bodies. Compression lets
   * someone who can both put chosen text into a request body beside a secret and see the sizes of
   * many such requests guess the secret from how well each one compresses.
   */
  linkRequestCompression?: boolean;
}
