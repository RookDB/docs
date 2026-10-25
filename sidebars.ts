import type { SidebarsConfig } from "@docusaurus/plugin-content-docs";

const sidebars: SidebarsConfig = {
  tutorialSidebar: [
    "index",
    "CLI",
    {
      type: "category",
      label: "How It Works",
      collapsed: false,
      items: [
        "how-it-works/architecture",
        "how-it-works/statements",
        "how-it-works/filtering-and-indexes",
      ],
    },
    {
      type: "category",
      label: "Storage",
      collapsed: false,
      items: [
        "storage/data-directory",
        "storage/tables-and-pages",
        "storage/rows-and-types",
      ],
    },
    {
      type: "category",
      label: "Reference",
      collapsed: false,
      items: ["reference/Rook-Parser", "reference/engine-api"],
    },
    "developer-guide",
  ],
};

export default sidebars;
