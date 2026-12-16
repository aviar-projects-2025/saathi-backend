import { derivePublicLocationLabel } from "./location.js";
export const publicLabel = value => derivePublicLocationLabel(value || "") || "";
export const publicUserFields = "firstName lastName profileImage zipcode language ratingAvg ratingCount completedRideCount referredBy";
export const publicRide = ride => {
    console.log(ride,'rrrrr')
  if (!ride) return ride;
  const r = ride.toObject ? ride.toObject() : ride;
  const from = publicLabel(r.from), destination = publicLabel(r.destination);
  const keys = "_id createdBy actualDriver kind modeOfTravel distanceKm duration startTime endTime timeZone category availableSeats totalSeats fuelSharing costPerSeat luggageSpace childFriendly recurringRide womenOnly helpCanOffer flexibility passengers bags womenDriversOnly travelingWithChild fromAirport toAirport flightNumber airlineName travellerType language ageGroupPreference medicalAssistance languageSupport transitHelp baggageHelp genderPreference status travelStatus createdAt updatedAt isUS".split(" ");
  return { ...Object.fromEntries(keys.filter(k => k in r).map(k => [k,r[k]])), from, destination, fromPublic: from, destinationPublic: destination, fromLocation: {address:from}, destinationLocation:{address:destination}, exactPickup:"", notes:"", description:"" };
};
export const safeBooking = (booking, viewerId) => {
  if (!booking) return booking;
  const b = booking.toObject ? booking.toObject() : booking;
  const r = b.rideId;
  if (!r || !r.createdBy) return b;
  const owner = String(r.createdBy?._id || r.createdBy) === String(viewerId);
  const accepted = String(b.requestedBy?._id || b.requestedBy) === String(viewerId) && b.status === "ACCEPTED" && Number(b.approvedSeats)>0;
  return {...b, rideId: owner || accepted ? r : publicRide(r)};
};