export declare function confirmServingActivation(options: {
  home: string;
  packageDir: string;
  version: string;
  attempt: string;
}): "committed" | "unproven" | "superseded";
export declare function updateContention(home: string): string;
