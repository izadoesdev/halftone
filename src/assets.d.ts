declare module "*.module.css" {
  const styles: Record<string, string>;
  export default styles;
}
declare module "*.css";
interface Map<K, V> {
  getOrInsertComputed(key: K, callbackfn: (key: K) => V): V;
}
