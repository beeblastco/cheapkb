import { check, read, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const config = read(run.dir, "sst.config.ts");
  const start = config.indexOf('"WebHeaders"');
  const block = config.slice(start, config.indexOf("StaticSite", start));

  return [
    check("sets corsConfig", /corsConfig:/.test(block), block.slice(0, 400)),
    check(
      "no CORS header as a custom header",
      !/header: ["']access-control/i.test(config),
      "CloudFront rejects CORS headers in customHeadersConfig",
    ),
    check(
      "every field CloudFront requires is set",
      [
        "accessControlAllowCredentials",
        "accessControlAllowHeaders",
        "accessControlAllowMethods",
        "accessControlAllowOrigins",
        "originOverride",
      ].every((field) => block.includes(field)),
      block.slice(0, 400),
    ),
  ];
}
