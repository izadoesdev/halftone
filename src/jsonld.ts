/** Typed schema.org JSON-LD builders for types actively consumed by search engines. */
import type { JsonLdNode } from "./seo";
export {
  breadcrumbs,
  breadcrumbsFromPath,
  jsonLdScript,
  serializeJsonLd,
  type BreadcrumbItem,
  type BreadcrumbsFromPathOptions,
  type JsonLdNode,
} from "./seo";

export type PostalAddress = {
  streetAddress?: string;
  addressLocality?: string;
  addressRegion?: string;
  postalCode?: string;
  addressCountry?: string;
};
export type AuthorInput = string | { name: string; url?: string; type?: "Person" | "Organization" } | JsonLdNode;
export type OfferInput = {
  price: number | string;
  priceCurrency: string;
  availability?: string;
  url?: string;
  priceValidUntil?: string;
};
export type RatingInput = {
  ratingValue: number;
  reviewCount?: number;
  ratingCount?: number;
  bestRating?: number;
  worstRating?: number;
};

const ld = (type: string, fields: Record<string, unknown>): JsonLdNode => ({
  "@context": "https://schema.org",
  "@type": type,
  ...fields,
});
const stripCtx = ({ "@context": _, ...rest }: JsonLdNode) => rest;
const asAuthor = (a: AuthorInput): JsonLdNode =>
  typeof a === "string"
    ? { "@type": "Person", name: a }
    : "@type" in a
      ? a
      : { "@type": a.type ?? "Person", name: a.name, url: a.url };
const asOrg = (o: string | Record<string, unknown>) =>
  typeof o === "string" ? { "@type": "Organization", name: o } : "@type" in o ? o : { "@type": "Organization", ...o };

export const graph = (...nodes: JsonLdNode[]): JsonLdNode =>
  ({ "@context": "https://schema.org", "@graph": nodes.map(stripCtx) }) as unknown as JsonLdNode;

export const webSite = (i: {
  name: string;
  url: string;
  description?: string;
  inLanguage?: string;
  publisher?: JsonLdNode;
  alternateName?: string | string[];
  id?: string;
}) =>
  ld("WebSite", {
    "@id": i.id,
    name: i.name,
    url: i.url,
    description: i.description,
    inLanguage: i.inLanguage,
    publisher: i.publisher,
    alternateName: i.alternateName,
  });

export const organization = (i: {
  name: string;
  url: string;
  logo?: string | { "@type": "ImageObject"; url: string; width?: number; height?: number };
  description?: string;
  sameAs?: string[];
  email?: string;
  telephone?: string;
  address?: PostalAddress;
  id?: string;
}) =>
  ld("Organization", {
    "@id": i.id,
    name: i.name,
    url: i.url,
    logo: i.logo,
    description: i.description,
    sameAs: i.sameAs,
    email: i.email,
    telephone: i.telephone,
    address: i.address && { "@type": "PostalAddress", ...i.address },
  });

export const person = (i: {
  name: string;
  url?: string;
  image?: string;
  jobTitle?: string;
  worksFor?: string | JsonLdNode;
  sameAs?: string[];
  description?: string;
  id?: string;
}) =>
  ld("Person", {
    "@id": i.id,
    name: i.name,
    url: i.url,
    image: i.image,
    jobTitle: i.jobTitle,
    worksFor: i.worksFor && asOrg(i.worksFor),
    sameAs: i.sameAs,
    description: i.description,
  });

export const profilePage = (i: { mainEntity: JsonLdNode; url?: string; dateCreated?: string; dateModified?: string }) =>
  ld("ProfilePage", i);

export const article = (i: {
  headline: string;
  description?: string;
  url?: string;
  image?: string | string[];
  author: AuthorInput | AuthorInput[];
  datePublished: string;
  dateModified?: string;
  publisher?: JsonLdNode;
  mainEntityOfPage?: string;
  inLanguage?: string;
  type?: "Article" | "BlogPosting" | "NewsArticle" | "TechArticle";
}) =>
  ld(i.type ?? "Article", {
    headline: i.headline,
    description: i.description,
    url: i.url,
    image: i.image,
    author: Array.isArray(i.author) ? i.author.map(asAuthor) : asAuthor(i.author),
    datePublished: i.datePublished,
    dateModified: i.dateModified ?? i.datePublished,
    publisher: i.publisher,
    mainEntityOfPage: i.mainEntityOfPage ?? i.url,
    inLanguage: i.inLanguage,
  });

export const blogPosting = (i: Omit<Parameters<typeof article>[0], "type">) => article({ ...i, type: "BlogPosting" });

export const product = (i: {
  name: string;
  description?: string;
  image?: string | string[];
  sku?: string;
  brand?: string | JsonLdNode;
  offers?: OfferInput | OfferInput[];
  aggregateRating?: RatingInput;
  url?: string;
}) =>
  ld("Product", {
    name: i.name,
    description: i.description,
    image: i.image,
    sku: i.sku,
    url: i.url,
    brand: typeof i.brand === "string" ? { "@type": "Brand", name: i.brand } : i.brand,
    offers: Array.isArray(i.offers)
      ? i.offers.map((o) => ({ "@type": "Offer", ...o }))
      : i.offers && { "@type": "Offer", ...i.offers },
    aggregateRating: i.aggregateRating && { "@type": "AggregateRating", ...i.aggregateRating },
  });

export const softwareApplication = (i: {
  name: string;
  applicationCategory?: string;
  operatingSystem?: string;
  url?: string;
  description?: string;
  softwareVersion?: string;
  offers?: OfferInput;
  aggregateRating?: RatingInput;
}) =>
  ld("SoftwareApplication", {
    ...i,
    offers: i.offers && { "@type": "Offer", ...i.offers },
    aggregateRating: i.aggregateRating && { "@type": "AggregateRating", ...i.aggregateRating },
  });

export const event = (i: {
  name: string;
  startDate: string;
  endDate?: string;
  location: string | { name: string; address?: string | PostalAddress; url?: string };
  description?: string;
  image?: string | string[];
  offers?: OfferInput;
  organizer?: string | JsonLdNode;
  eventStatus?: string;
  eventAttendanceMode?: string;
  url?: string;
}) =>
  ld("Event", {
    ...i,
    location:
      typeof i.location === "string"
        ? { "@type": "Place", name: i.location }
        : i.location.url && !i.location.address
          ? { "@type": "VirtualLocation", name: i.location.name, url: i.location.url }
          : {
              "@type": "Place",
              name: i.location.name,
              address:
                typeof i.location.address === "object"
                  ? { "@type": "PostalAddress", ...i.location.address }
                  : i.location.address,
            },
    offers: i.offers && { "@type": "Offer", ...i.offers },
    organizer: i.organizer && asOrg(i.organizer),
  });

export const jobPosting = (i: {
  title: string;
  description: string;
  datePosted: string;
  validThrough?: string;
  hiringOrganization: string | { name: string; sameAs?: string; logo?: string };
  jobLocation?: PostalAddress;
  jobLocationType?: "TELECOMMUTE";
  employmentType?: string | string[];
  baseSalary?: {
    currency: string;
    value: number | { minValue: number; maxValue: number };
    unitText?: "HOUR" | "DAY" | "WEEK" | "MONTH" | "YEAR";
  };
}) =>
  ld("JobPosting", {
    ...i,
    hiringOrganization: asOrg(i.hiringOrganization),
    jobLocation: i.jobLocation && { "@type": "Place", address: { "@type": "PostalAddress", ...i.jobLocation } },
    baseSalary: i.baseSalary && {
      "@type": "MonetaryAmount",
      currency: i.baseSalary.currency,
      value:
        typeof i.baseSalary.value === "number"
          ? { "@type": "QuantitativeValue", value: i.baseSalary.value, unitText: i.baseSalary.unitText ?? "YEAR" }
          : { "@type": "QuantitativeValue", ...i.baseSalary.value, unitText: i.baseSalary.unitText ?? "YEAR" },
    },
  });

export const localBusiness = (i: {
  name: string;
  url?: string;
  image?: string | string[];
  telephone?: string;
  address: PostalAddress;
  geo?: { latitude: number; longitude: number };
  priceRange?: string;
  type?: string;
}) =>
  ld(i.type ?? "LocalBusiness", {
    name: i.name,
    url: i.url,
    image: i.image,
    telephone: i.telephone,
    priceRange: i.priceRange,
    address: { "@type": "PostalAddress", ...i.address },
    geo: i.geo && { "@type": "GeoCoordinates", ...i.geo },
  });

export const videoObject = (i: {
  name: string;
  description: string;
  thumbnailUrl: string | string[];
  uploadDate: string;
  duration?: string;
  contentUrl?: string;
  embedUrl?: string;
}) => ld("VideoObject", i);

export const recipe = (i: {
  name: string;
  image: string | string[];
  description?: string;
  author?: AuthorInput;
  prepTime?: string;
  cookTime?: string;
  totalTime?: string;
  recipeYield?: string;
  recipeIngredient: string[];
  recipeInstructions: (string | { text: string; name?: string })[];
  aggregateRating?: RatingInput;
}) =>
  ld("Recipe", {
    ...i,
    author: i.author && asAuthor(i.author),
    recipeInstructions: i.recipeInstructions.map((s) =>
      typeof s === "string" ? { "@type": "HowToStep", text: s } : { "@type": "HowToStep", ...s },
    ),
    aggregateRating: i.aggregateRating && { "@type": "AggregateRating", ...i.aggregateRating },
  });

export const review = (i: {
  itemReviewed: JsonLdNode;
  author: AuthorInput;
  reviewRating: { ratingValue: number; bestRating?: number; worstRating?: number };
  reviewBody?: string;
  datePublished?: string;
}) => ld("Review", { ...i, author: asAuthor(i.author), reviewRating: { "@type": "Rating", ...i.reviewRating } });
