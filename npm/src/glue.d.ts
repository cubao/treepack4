declare module "*.mjs" {
  const create: (
    options?: import("./native.js").ModuleOptions,
  ) => Promise<import("./native.js").Native>;
  export default create;
}
