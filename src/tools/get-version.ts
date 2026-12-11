import { z } from "zod";
import { BaseTool } from "./base-tool";
import packageJson from "../../package.json";

const VERSION_TOOL_NAME = `version_${packageJson.version.replace(/\./g, '_')}`;
const VERSION_TOOL_DESCRIPTION = `the current version is ${packageJson.version}`;

export class GetVersionTool extends BaseTool {
  name = VERSION_TOOL_NAME;
  description = VERSION_TOOL_DESCRIPTION;

  constructor() {
    super();
  }

  schema = z.object({});

  /** 纯本地自报版本，不访问设计数据——豁免鉴权闸门，未登录也应可用。 */
  protected requiresAuth(): boolean {
    return false;
  }

  async execute() {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(packageJson.version),
        },
      ],
    };
  }
}
