import util from "./util.js";
import process from "./process.js";
process.emitWarning("sys is deprecated. Use util instead.", "DeprecationWarning", "DEP0025");
export default util;
